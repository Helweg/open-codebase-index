//! Node-API boundary for one synchronous, environment-local replay session.

// The Rust test executable has no Node host, just like napi's generated tests.
#![cfg_attr(test, allow(dead_code))]

use std::cell::Cell;
use std::ffi::{c_void, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr::{null, null_mut, NonNull};
use std::rc::Rc;
use std::sync::LazyLock;

#[cfg(unix)]
use libloading::os::unix::Library;
#[cfg(windows)]
use libloading::os::windows::Library;
use napi::bindgen_prelude::{FromNapiValue, ToNapiValue};
use napi::{check_status, sys, Env, Error, JsObject, Property, Result, Status};

use crate::{parser::FunctionReplay, IndexedFunctionReplayInput};

// Stable Node-API v8 ABI, not exposed by the pinned napi-sys 2.x.
#[repr(C)]
struct TypeTag {
    lower: u64,
    upper: u64,
}

// Private to this adapter. Change the tag if the installed allocation type changes.
static REPLAY_TAG: TypeTag = TypeTag {
    lower: 0x79a0_bbe4_2f88_4fbd,
    upper: 0x990c_c085_e6cd_1b23,
};
type TagObject =
    unsafe extern "C" fn(sys::napi_env, sys::napi_value, *const TypeTag) -> sys::napi_status;
type CheckTag = unsafe extern "C" fn(
    sys::napi_env,
    sys::napi_value,
    *const TypeTag,
    *mut bool,
) -> sys::napi_status;

struct TagApi {
    _host: Library,
    tag: TagObject,
    check: CheckTag,
}

static TAG_API: LazyLock<std::result::Result<TagApi, libloading::Error>> =
    LazyLock::new(TagApi::load);

impl TagApi {
    fn load() -> std::result::Result<Self, libloading::Error> {
        // Look only in the running process, as napi-sys does on Windows.
        #[cfg(windows)]
        let host = Library::this()?;
        #[cfg(unix)]
        let host = unsafe {
            use libloading::os::unix::{RTLD_LAZY, RTLD_LOCAL};
            Library::open(None::<&std::ffi::OsStr>, RTLD_LAZY | RTLD_LOCAL)?
        };
        // SAFETY: signatures match js_native_api.h; the handle outlives both pointers.
        let (tag, check) = unsafe {
            (
                *host.get::<TagObject>(b"napi_type_tag_object\0")?,
                *host.get::<CheckTag>(b"napi_check_object_type_tag\0")?,
            )
        };
        Ok(Self {
            _host: host,
            tag,
            check,
        })
    }

    fn get() -> Result<&'static Self> {
        TAG_API.as_ref().map_err(|error| {
            Error::from_reason(format!("cannot resolve Node-API replay type tags: {error}"))
        })
    }
}

#[cfg_attr(not(test), napi_derive::module_exports)]
fn register_replay(mut exports: JsObject, env: Env) -> Result<()> {
    // The compat hook runs per env; only the host symbol table is process-wide.
    TagApi::get()?;
    let constructor = env.define_class(
        "IndexedFunctionReplay",
        construct,
        &[
            Property::new("queue")?.with_method(queue),
            Property::new("finish")?.with_method(finish),
            Property::new("pendingHighWater")?.with_method(pending_high_water),
            Property::new("pendingBytes")?.with_method(pending_bytes),
            Property::new("discard")?.with_method(discard),
        ],
    )?;
    exports.set_named_property("IndexedFunctionReplay", constructor)
}

type Slot = Cell<Option<FunctionReplay>>;

struct Lease {
    slot: Rc<Slot>,
    replay: Option<FunctionReplay>,
    keep: bool,
}

impl Lease {
    fn acquire(slot: Rc<Slot>) -> Result<Self> {
        let replay = slot
            .take()
            .ok_or_else(|| Error::from_reason("IndexedFunctionReplay is busy"))?;
        Ok(Self {
            slot,
            replay: Some(replay),
            keep: false,
        })
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        if let Some(mut replay) = self.replay.take() {
            if !self.keep {
                // Preserve spent budget and high water, release all pending work.
                replay.discard();
            }
            self.slot.set(Some(replay));
        }
    }
}

// Keep the initial strong count RAII-owned until the foreign API accepts it.
fn handoff<T>(
    value: Rc<T>,
    tag: impl FnOnce() -> Result<()>,
    wrap: impl FnOnce(*mut c_void) -> Result<()>,
) -> Result<()> {
    struct Uninstalled<T>(*const T);
    impl<T> Drop for Uninstalled<T> {
        fn drop(&mut self) {
            // SAFETY: this guard owns the strong count retained by into_raw.
            unsafe { Rc::decrement_strong_count(self.0) };
        }
    }

    let owner = Uninstalled(Rc::into_raw(value));
    tag()?;
    wrap(owner.0.cast_mut().cast())?;
    std::mem::forget(owner);
    Ok(())
}

unsafe extern "C" fn finalize(_: sys::napi_env, data: *mut c_void, _: *mut c_void) {
    // SAFETY: a successful wrap transfers exactly one strong count to this finalizer.
    unsafe { Rc::decrement_strong_count(data.cast::<Slot>()) };
}

unsafe extern "C" fn construct(
    env: sys::napi_env,
    info: sys::napi_callback_info,
) -> sys::napi_value {
    boundary::<0>(env, info, |call| {
        let mut target = null_mut();
        check_status!(unsafe { sys::napi_get_new_target(env, info, &mut target) })?;
        if target.is_null() || call.this.is_null() {
            return Err(Error::new(
                Status::InvalidArg,
                "IndexedFunctionReplay requires new",
            ));
        }
        let api = TagApi::get()?;
        handoff(
            Rc::new(Cell::new(Some(FunctionReplay::default()))),
            // SAFETY: only a fresh receiver can enter this branch. Branding does
            // not transfer ownership; wrapping is the last fallible step.
            || check_status!(unsafe { (api.tag)(env, call.this, &REPLAY_TAG) }),
            |data| {
                check_status!(unsafe {
                    sys::napi_wrap(env, call.this, data, Some(finalize), null_mut(), null_mut())
                })
            },
        )?;
        Ok(call.this)
    })
}

struct Call<const N: usize> {
    env: sys::napi_env,
    this: sys::napi_value,
    args: [sys::napi_value; N],
}

impl<const N: usize> Call<N> {
    fn slot(&self) -> Result<Rc<Slot>> {
        fn invalid() -> Error {
            Error::new(Status::InvalidArg, "invalid IndexedFunctionReplay receiver")
        }

        let mut kind = sys::ValueType::napi_undefined;
        check_status!(unsafe { sys::napi_typeof(self.env, self.this, &mut kind) })?;
        if kind != sys::ValueType::napi_object {
            return Err(invalid());
        }
        let mut matches = false;
        check_status!(unsafe {
            (TagApi::get()?.check)(self.env, self.this, &REPLAY_TAG, &mut matches)
        })?;
        if !matches {
            return Err(invalid());
        }
        let mut data = null_mut();
        check_status!(unsafe { sys::napi_unwrap(self.env, self.this, &mut data) })?;
        let data = NonNull::new(data.cast::<Slot>()).ok_or_else(invalid)?;
        // SAFETY: the live callback receiver roots the branded object's wrap,
        // installed only by construct. Retain a separate count for this call.
        unsafe {
            Rc::increment_strong_count(data.as_ptr());
            Ok(Rc::from_raw(data.as_ptr()))
        }
    }

    fn arg<T: FromNapiValue>(&self, index: usize) -> Result<T> {
        unsafe { T::from_napi_value(self.env, self.args[index]) }
    }

    fn encode<T: ToNapiValue>(&self, value: T) -> Result<sys::napi_value> {
        unsafe { T::to_napi_value(self.env, value) }
    }

    fn reload(&self, file: u32, snapshot: u32) -> Result<Option<IndexedFunctionReplayInput>> {
        let scope = HandleScope::open(self.env)?;
        let result = (|| {
            let receiver = self.encode(())?;
            let args = [self.encode(file)?, self.encode(snapshot)?];
            let mut input = null_mut();
            // Leave JS throws pending in the env; they survive closing the
            // handle scope without a reference or a get-and-rethrow cycle.
            check_status!(
                unsafe {
                    sys::napi_call_function(
                        self.env,
                        receiver,
                        self.args[0],
                        args.len(),
                        args.as_ptr(),
                        &mut input,
                    )
                },
                "could not reload the indexed function snapshot"
            )?;
            unsafe { FromNapiValue::from_napi_value(self.env, input) }
        })();
        let closed = scope.close();
        let input = result?;
        closed?;
        Ok(input)
    }
}

struct HandleScope {
    env: sys::napi_env,
    raw: sys::napi_handle_scope,
}

impl HandleScope {
    fn open(env: sys::napi_env) -> Result<Self> {
        let mut raw = null_mut();
        check_status!(unsafe { sys::napi_open_handle_scope(env, &mut raw) })?;
        Ok(Self { env, raw })
    }

    fn close(mut self) -> Result<()> {
        let raw = std::mem::replace(&mut self.raw, null_mut());
        check_status!(unsafe { sys::napi_close_handle_scope(self.env, raw) })
    }
}

impl Drop for HandleScope {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { sys::napi_close_handle_scope(self.env, self.raw) };
        }
    }
}

// Called only by Node-API entrypoints: env/info and every raw value obtained
// here belong to the same live callback. No raw handle is stored on the replay.
fn boundary<const N: usize>(
    env: sys::napi_env,
    info: sys::napi_callback_info,
    run: impl FnOnce(Call<N>) -> Result<sys::napi_value>,
) -> sys::napi_value {
    let result = catch_unwind(AssertUnwindSafe(|| {
        let mut call = Call {
            env,
            this: null_mut(),
            args: [null_mut(); N],
        };
        let mut argc = N;
        let argv = if N == 0 {
            null_mut()
        } else {
            call.args.as_mut_ptr()
        };
        check_status!(unsafe {
            sys::napi_get_cb_info(env, info, &mut argc, argv, &mut call.this, null_mut())
        })?;
        run(call)
    }));
    let error = match result {
        Ok(Ok(value)) => return value,
        Ok(Err(error)) => error,
        Err(_) => Error::from_reason("IndexedFunctionReplay failed unexpectedly"),
    };
    let mut pending = false;
    if unsafe { sys::napi_is_exception_pending(env, &mut pending) } == sys::Status::napi_ok
        && !pending
    {
        let code = CString::new(error.status.as_ref()).ok();
        let reason = CString::new(error.reason).ok();
        unsafe {
            sys::napi_throw_error(
                env,
                code.as_ref().map_or(null(), |code| code.as_ptr()),
                reason
                    .as_ref()
                    .map_or(c"IndexedFunctionReplay failed".as_ptr(), |reason| {
                        reason.as_ptr()
                    }),
            )
        };
    }
    null_mut()
}

fn with_replay<const N: usize>(
    env: sys::napi_env,
    info: sys::napi_callback_info,
    run: impl FnOnce(Call<N>, &mut FunctionReplay) -> Result<sys::napi_value>,
) -> sys::napi_value {
    boundary(env, info, |call| {
        let mut lease = Lease::acquire(call.slot()?)?;
        // The only exclusive reference below is to call-local state. The slot
        // stays empty (Busy) through decoding, JS reload, and result encoding.
        let replay = lease.replay.as_mut().expect("acquired lease owns replay");
        let result = run(call, replay)?;
        lease.keep = true;
        Ok(result)
    })
}

unsafe extern "C" fn queue(env: sys::napi_env, info: sys::napi_callback_info) -> sys::napi_value {
    with_replay::<4>(env, info, |call, replay| {
        let file_path = call.arg(0)?;
        let chunks = call.arg(1)?;
        let snapshots = call.arg(2)?;
        let source: Option<String> = call.arg(3)?;
        replay
            .queue(file_path, chunks, snapshots, source.as_deref())
            .map_err(|error| Error::from_reason(error.to_string()))?;
        call.encode(())
    })
}

unsafe extern "C" fn finish(env: sys::napi_env, info: sys::napi_callback_info) -> sys::napi_value {
    with_replay::<1>(env, info, |call, replay| {
        let mut kind = sys::ValueType::napi_undefined;
        check_status!(unsafe { sys::napi_typeof(env, call.args[0], &mut kind) })?;
        if kind != sys::ValueType::napi_function {
            return Err(Error::new(
                Status::InvalidArg,
                "finish requires a reload function",
            ));
        }
        let mut reload_error = None;
        let proofs = replay.finish(|file, snapshot| {
            call.reload(file, snapshot).map_err(|error| {
                reload_error = Some(error);
                anyhow::anyhow!("could not reload the indexed function snapshot")
            })
        });
        if let Some(error) = reload_error {
            return Err(error);
        }
        call.encode(proofs.map_err(|error| Error::from_reason(error.to_string()))?)
    })
}

unsafe extern "C" fn pending_high_water(
    env: sys::napi_env,
    info: sys::napi_callback_info,
) -> sys::napi_value {
    with_replay::<0>(env, info, |call, replay| {
        call.encode(replay.pending_high_water())
    })
}

unsafe extern "C" fn pending_bytes(
    env: sys::napi_env,
    info: sys::napi_callback_info,
) -> sys::napi_value {
    with_replay::<0>(env, info, |call, replay| {
        call.encode(replay.pending_bytes())
    })
}

unsafe extern "C" fn discard(env: sys::napi_env, info: sys::napi_callback_info) -> sys::napi_value {
    with_replay::<0>(env, info, |call, replay| {
        replay.discard();
        call.encode(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_tag_drops_the_untransferred_owner_without_wrapping() {
        let value = Rc::new(Cell::new(Some(FunctionReplay::default())));
        let witness = Rc::downgrade(&value);
        let result = handoff(
            value,
            || check_status!(sys::Status::napi_invalid_arg),
            |_| panic!("failed tag must not reach wrap"),
        );
        assert_eq!(result.unwrap_err().status, Status::InvalidArg);
        assert!(witness.upgrade().is_none());
    }

    #[test]
    fn failed_wrap_drops_the_untransferred_owner() {
        let value = Rc::new(Cell::new(Some(FunctionReplay::default())));
        let witness = Rc::downgrade(&value);
        let result = handoff(
            value,
            || Ok(()),
            |_| check_status!(sys::Status::napi_generic_failure),
        );
        assert_eq!(result.unwrap_err().status, Status::GenericFailure);
        assert!(witness.upgrade().is_none());
    }

    #[test]
    fn finalizer_releases_the_single_wrap_owner_with_abandoned_work() {
        let mut replay = FunctionReplay::default();
        replay
            .queue("abandoned.ts".to_owned(), Vec::new(), Vec::new(), None)
            .expect("queue abandoned work");
        let value = Rc::new(Cell::new(Some(replay)));
        let witness = Rc::downgrade(&value);
        let mut installed = null_mut();
        handoff(
            value,
            || Ok(()),
            |data| {
                installed = data;
                Ok(())
            },
        )
        .expect("install succeeds");
        assert_eq!(witness.strong_count(), 1);
        // The real finalizer doesn't use env or hint and calls no Node-API.
        unsafe { finalize(null_mut(), installed, null_mut()) };
        assert!(witness.upgrade().is_none());
    }
}
