use std::ffi::{CStr, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr::{null, null_mut};

use napi::{check_status, sys, Error, Result};

pub(crate) struct Call<const N: usize> {
    pub(crate) env: sys::napi_env,
    pub(crate) this: sys::napi_value,
    pub(crate) args: [sys::napi_value; N],
}

// Called only by Node-API entrypoints: env/info and every raw value obtained
// here belong to the same live callback.
pub(crate) fn boundary<const N: usize>(
    env: sys::napi_env,
    info: sys::napi_callback_info,
    unexpected: &'static str,
    fallback: &'static CStr,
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
        Err(_) => Error::from_reason(unexpected),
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
                reason.as_deref().unwrap_or(fallback).as_ptr(),
            )
        };
    }
    null_mut()
}
