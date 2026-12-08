// The Rust test executable has no Node host.
#![cfg_attr(test, allow(dead_code))]

use napi::{
    check_status, sys, Env, Error, JsObject, JsString, NapiRaw, NapiValue, Property, Result,
    Status, Task,
};
use std::cell::Cell;
use std::ffi::{c_void, CStr};
use std::io;
use std::marker::PhantomData;
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::ptr::{null_mut, NonNull};
use std::sync::Arc;

use crate::bindings::callback::{boundary, Call};
use crate::bindings::type_tag::{TagApi, TypeTag};

// Each tag is private to the exact allocation type it guards. JS prototypes
// and Node-API wrap status alone do not establish native allocation identity.
struct Class<T> {
    tag: TypeTag,
    value: PhantomData<fn() -> T>,
}

impl<T> Class<T> {
    const fn new(lower: u64, upper: u64) -> Self {
        Self {
            tag: TypeTag { lower, upper },
            value: PhantomData,
        }
    }

    fn install(&self, env: &Env, object: &JsObject, value: T) -> Result<()> {
        let api = peer_tag_api()?;
        // SAFETY: object is live in this env. Tagging transfers no ownership.
        let raw = unsafe { object.raw() };
        check_status!(unsafe { (api.tag)(env.raw(), raw, &self.tag) })?;
        handoff(Box::new(value), |data| {
            // SAFETY: the guard owns data until wrap succeeds; the finalizer
            // then owns it. This is the last fallible step.
            check_status!(unsafe {
                sys::napi_wrap(
                    env.raw(),
                    raw,
                    data,
                    Some(finalize::<T>),
                    null_mut(),
                    null_mut(),
                )
            })
        })
    }

    fn get<'js>(&self, env: &Env, object: &'js JsObject) -> Result<&'js T> {
        let invalid = || Error::new(Status::InvalidArg, "invalid peer socket receiver");
        let raw = unsafe { object.raw() };
        let mut matches = false;
        check_status!(unsafe { (peer_tag_api()?.check)(env.raw(), raw, &self.tag, &mut matches) })?;
        if !matches {
            return Err(invalid());
        }
        let mut data = null_mut();
        check_status!(unsafe { sys::napi_unwrap(env.raw(), raw, &mut data) })?;
        let data = NonNull::new(data.cast::<T>()).ok_or_else(invalid)?;
        // SAFETY: only install pairs this private tag with T. The live
        // receiver roots the wrap for this callback; we never borrow mutably.
        Ok(unsafe { data.as_ref() })
    }
}

fn peer_tag_api() -> Result<&'static TagApi> {
    TagApi::get().map_err(|error| {
        Error::from_reason(format!(
            "cannot resolve Node-API peer socket type tags: {error}"
        ))
    })
}

fn handoff<T>(value: Box<T>, wrap: impl FnOnce(*mut c_void) -> Result<()>) -> Result<()> {
    struct Uninstalled<T>(*mut T);
    impl<T> Drop for Uninstalled<T> {
        fn drop(&mut self) {
            // SAFETY: this guard retains the unique ownership from into_raw.
            drop(unsafe { Box::from_raw(self.0) });
        }
    }

    let owner = Uninstalled(Box::into_raw(value));
    wrap(owner.0.cast())?;
    std::mem::forget(owner);
    Ok(())
}

unsafe extern "C" fn finalize<T>(_: sys::napi_env, data: *mut c_void, _: *mut c_void) {
    // SAFETY: successful install transferred one box to this finalizer.
    drop(unsafe { Box::from_raw(data.cast::<T>()) });
}

static LISTENER_CLASS: Class<Arc<Listener>> =
    Class::new(0x10f6_0620_2c45_43e1, 0x9c9b_9bb1_971c_a2cc);
static PEER_CLASS: Class<Cell<Option<UnixStream>>> =
    Class::new(0x57f9_b72b_372e_42a6, 0x8cdf_e865_9a00_32bf);

#[cfg_attr(not(test), napi_derive::module_exports)]
fn register_peer_socket(mut exports: JsObject, env: Env) -> Result<()> {
    peer_tag_api()?;
    let constructor = env.define_class(
        "PeerSocketListener",
        construct_listener,
        &[
            Property::new("accept")?.with_method(accept),
            Property::new("stop")?.with_method(stop),
        ],
    )?;
    exports.set_named_property("PeerSocketListener", constructor)
}

fn io_error(error: io::Error) -> Error {
    Error::from_reason(error.to_string())
}

struct Listener {
    socket: UnixListener,
    wake: OwnedFd,
}

impl Listener {
    fn new(path: &str) -> Result<Self> {
        // SAFETY: eventfd returns an owned descriptor on success.
        let wake = unsafe { libc::eventfd(0, libc::EFD_CLOEXEC | libc::EFD_NONBLOCK) };
        if wake < 0 {
            return Err(io_error(io::Error::last_os_error()));
        }
        let wake = unsafe { OwnedFd::from_raw_fd(wake) };
        let socket = UnixListener::bind(path).map_err(io_error)?;
        socket.set_nonblocking(true).map_err(io_error)?;
        Ok(Self { socket, wake })
    }

    fn stop(&self) -> Result<()> {
        let value = 1u64.to_ne_bytes();
        // SAFETY: the eventfd and the eight-byte buffer remain live through write.
        let written =
            unsafe { libc::write(self.wake.as_raw_fd(), value.as_ptr().cast(), value.len()) };
        if written < 0 {
            return Err(io_error(io::Error::last_os_error()));
        }
        Ok(())
    }
}

fn peer_callback<const N: usize>(
    env: sys::napi_env,
    info: sys::napi_callback_info,
    run: impl FnOnce(Call<N>, Env, JsObject) -> Result<sys::napi_value>,
) -> sys::napi_value {
    boundary(
        env,
        info,
        "peer socket callback failed unexpectedly",
        c"peer socket callback failed",
        |call| {
            let object = unsafe { JsObject::from_raw(env, call.this)? };
            run(call, unsafe { Env::from_raw(env) }, object)
        },
    )
}

unsafe extern "C" fn construct_listener(
    env: sys::napi_env,
    info: sys::napi_callback_info,
) -> sys::napi_value {
    peer_callback::<1>(env, info, |call, env, object| {
        let mut target = null_mut();
        check_status!(unsafe { sys::napi_get_new_target(call.env, info, &mut target) })?;
        if target.is_null() {
            return Err(Error::new(
                Status::InvalidArg,
                "PeerSocketListener requires new",
            ));
        }
        let value = call.args[0];
        let mut kind = sys::ValueType::napi_undefined;
        // Check the primitive type without coercion or inspecting the value for diagnostics.
        check_status!(unsafe { sys::napi_typeof(call.env, value, &mut kind) })?;
        if kind != sys::ValueType::napi_string {
            return Err(Error::new(
                Status::InvalidArg,
                "socket path must be a string",
            ));
        }
        // SAFETY: typeof confirmed a primitive string in this live callback.
        let path = unsafe { JsString::from_raw_unchecked(call.env, value) }.into_utf8()?;
        LISTENER_CLASS.install(&env, &object, Arc::new(Listener::new(path.as_str()?)?))?;
        Ok(call.this)
    })
}

unsafe extern "C" fn accept(env: sys::napi_env, info: sys::napi_callback_info) -> sys::napi_value {
    peer_callback::<0>(env, info, |_, env, object| {
        let listener = LISTENER_CLASS.get(&env, &object)?;
        let work = env.spawn(AcceptPeer(Arc::clone(listener)))?;
        Ok(unsafe { work.promise_object().raw() })
    })
}

unsafe extern "C" fn stop(env: sys::napi_env, info: sys::napi_callback_info) -> sys::napi_value {
    peer_callback::<0>(env, info, |_, env, object| {
        LISTENER_CLASS.get(&env, &object)?.stop()?;
        Ok(unsafe { env.get_undefined()?.raw() })
    })
}

struct AcceptPeer(Arc<Listener>);

impl Task for AcceptPeer {
    type Output = Option<PeerSocket>;
    type JsValue = Option<JsObject>;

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

    fn resolve(&mut self, env: Env, output: Self::Output) -> Result<Self::JsValue> {
        output.map(|peer| peer.into_object(&env)).transpose()
    }
}

struct PeerSocket {
    stream: UnixStream,
    credentials: libc::ucred,
}

fn fixed_property(name: &'static CStr, value: sys::napi_value) -> sys::napi_property_descriptor {
    sys::napi_property_descriptor {
        utf8name: name.as_ptr(),
        name: null_mut(),
        method: None,
        getter: None,
        setter: None,
        value,
        attributes: sys::PropertyAttributes::default,
        data: null_mut(),
    }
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
            stream,
            credentials,
        })
    }

    fn into_object(self, env: &Env) -> Result<JsObject> {
        let object = env.create_object()?;
        let pid = env.create_int32(self.credentials.pid)?;
        let uid = env.create_uint32(self.credentials.uid)?;
        let gid = env.create_uint32(self.credentials.gid)?;
        // SAFETY: object and values are live in env; define_properties reads
        // these stack descriptors synchronously. No callback owns descriptor data.
        check_status!(unsafe {
            let properties = [
                fixed_property(c"pid", pid.raw()),
                fixed_property(c"uid", uid.raw()),
                fixed_property(c"gid", gid.raw()),
                sys::napi_property_descriptor {
                    method: Some(take_fd),
                    ..fixed_property(c"takeFd", null_mut())
                },
            ];
            sys::napi_define_properties(
                env.raw(),
                object.raw(),
                properties.len(),
                properties.as_ptr(),
            )
        })?;
        PEER_CLASS.install(env, &object, Cell::new(Some(self.stream)))?;
        Ok(object)
    }
}

unsafe extern "C" fn take_fd(env: sys::napi_env, info: sys::napi_callback_info) -> sys::napi_value {
    peer_callback::<0>(env, info, |_, env, object| {
        let stream = PEER_CLASS
            .get(&env, &object)?
            .take()
            .ok_or_else(|| Error::from_reason("Peer descriptor already transferred"))?;
        // Keep ownership until the return value exists. On encoding failure
        // the stream closes here; on success ownership passes to Node.
        let fd = env.create_int32(stream.as_raw_fd())?;
        let _ = stream.into_raw_fd();
        Ok(unsafe { fd.raw() })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrap_failure_or_finalizer_closes_owned_socket() {
        for success in [false, true] {
            let (owned, mut remote) = UnixStream::pair().unwrap();
            remote.set_nonblocking(true).unwrap();
            let mut retained = null_mut();
            let result = handoff(Box::new(owned), |data| {
                if success {
                    retained = data;
                    Ok(())
                } else {
                    Err(Error::from_reason("wrap unavailable"))
                }
            });
            let mut byte = [0];
            if success {
                result.unwrap();
                assert_eq!(
                    io::Read::read(&mut remote, &mut byte).unwrap_err().kind(),
                    io::ErrorKind::WouldBlock
                );
                // SAFETY: the successful handoff retained this live box.
                unsafe { finalize::<UnixStream>(null_mut(), retained, null_mut()) };
            } else {
                result.unwrap_err();
            }
            assert_eq!(io::Read::read(&mut remote, &mut byte).unwrap(), 0);
        }
    }
}
