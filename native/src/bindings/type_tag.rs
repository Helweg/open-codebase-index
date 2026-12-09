use std::sync::LazyLock;

#[cfg(unix)]
use libloading::os::unix::Library;
#[cfg(windows)]
use libloading::os::windows::Library;
use napi::sys;

// Stable Node-API v8 ABI, not exposed by the pinned napi-sys 2.x.
#[repr(C)]
pub(crate) struct TypeTag {
    pub(crate) lower: u64,
    pub(crate) upper: u64,
}

type TagObject =
    unsafe extern "C" fn(sys::napi_env, sys::napi_value, *const TypeTag) -> sys::napi_status;
type CheckTag = unsafe extern "C" fn(
    sys::napi_env,
    sys::napi_value,
    *const TypeTag,
    *mut bool,
) -> sys::napi_status;

pub(crate) struct TagApi {
    _host: Library,
    pub(crate) tag: TagObject,
    pub(crate) check: CheckTag,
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

    pub(crate) fn get() -> std::result::Result<&'static Self, &'static libloading::Error> {
        TAG_API.as_ref()
    }
}
