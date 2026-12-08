use napi::{bindgen_prelude::AsyncTask, Env, Error, Result, Task};
use napi_derive::napi;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::Arc;

fn io_error(error: io::Error) -> Error {
    Error::from_reason(error.to_string())
}

struct Listener {
    socket: UnixListener,
    wake: OwnedFd,
}

#[napi]
pub struct PeerSocketListener {
    inner: Arc<Listener>,
}

#[napi]
impl PeerSocketListener {
    #[napi(constructor)]
    pub fn new(path: String) -> Result<Self> {
        // SAFETY: eventfd returns an owned descriptor on success.
        let wake = unsafe { libc::eventfd(0, libc::EFD_CLOEXEC | libc::EFD_NONBLOCK) };
        if wake < 0 {
            return Err(io_error(io::Error::last_os_error()));
        }
        let wake = unsafe { OwnedFd::from_raw_fd(wake) };
        let socket = UnixListener::bind(path).map_err(io_error)?;
        socket.set_nonblocking(true).map_err(io_error)?;
        Ok(Self {
            inner: Arc::new(Listener { socket, wake }),
        })
    }

    #[napi]
    pub fn accept(&self) -> AsyncTask<AcceptPeer> {
        AsyncTask::new(AcceptPeer(Arc::clone(&self.inner)))
    }

    #[napi]
    pub fn stop(&self) -> Result<()> {
        let value = 1u64.to_ne_bytes();
        // SAFETY: the eventfd and the eight-byte buffer remain live through write.
        let written = unsafe {
            libc::write(
                self.inner.wake.as_raw_fd(),
                value.as_ptr().cast(),
                value.len(),
            )
        };
        if written < 0 {
            return Err(io_error(io::Error::last_os_error()));
        }
        Ok(())
    }
}

pub struct AcceptPeer(Arc<Listener>);

impl Task for AcceptPeer {
    type Output = Option<PeerSocket>;
    type JsValue = Option<PeerSocket>;

    fn compute(&mut self) -> Result<Self::Output> {
        let mut fds = [
            libc::pollfd {
                fd: self.0.wake.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: self.0.socket.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        loop {
            // SAFETY: fds provides two writable pollfd slots and Arc retains both descriptors.
            if unsafe { libc::poll(fds.as_mut_ptr(), 2, -1) } < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(io_error(error));
            }
            if fds[0].revents != 0 {
                return Ok(None);
            }
            match self.0.socket.accept() {
                Ok((stream, _)) => {
                    // This stream is not the listener. Drop it on any failed credential
                    // acquisition or stream setup, then continue accepting other peers.
                    if let Some(peer) = PeerSocket::new(stream) {
                        return Ok(Some(peer));
                    }
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                    ) =>
                {
                    continue
                }
                Err(error) => return Err(io_error(error)),
            }
        }
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub struct PeerSocket {
    stream: Option<UnixStream>,
    credentials: libc::ucred,
}

impl PeerSocket {
    fn new(stream: UnixStream) -> Option<Self> {
        let mut credentials = libc::ucred {
            pid: 0,
            uid: u32::MAX,
            gid: u32::MAX,
        };
        let expected = size_of::<libc::ucred>() as libc::socklen_t;
        let mut length = expected;
        // SAFETY: credentials has the correct SOL_SOCKET/SO_PEERCRED layout and length.
        let code = unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                (&mut credentials as *mut libc::ucred).cast(),
                &mut length,
            )
        };
        if code != 0
            || length != expected
            || credentials.pid <= 0
            || credentials.uid == u32::MAX
            || credentials.gid == u32::MAX
        {
            return None;
        }
        stream.set_nonblocking(true).ok()?;
        Some(Self {
            stream: Some(stream),
            credentials,
        })
    }
}

#[napi]
impl PeerSocket {
    #[napi(getter)]
    pub fn pid(&self) -> i32 {
        self.credentials.pid
    }

    #[napi(getter)]
    pub fn uid(&self) -> u32 {
        self.credentials.uid
    }

    #[napi(getter)]
    pub fn gid(&self) -> u32 {
        self.credentials.gid
    }

    /// Transfer the descriptor into a Node net.Socket (the public fd constructor).
    #[napi]
    pub fn take_fd(&mut self) -> Result<i32> {
        self.stream
            .take()
            .map(IntoRawFd::into_raw_fd)
            .ok_or_else(|| Error::from_reason("Peer descriptor already transferred"))
    }
}
