//! 原生 API 的公共支撑：panic 兜底与返回值缓冲区。

use std::{
    ffi::{
        CStr,
        CString,
        c_char,
    },
    panic,
    sync::{
        LazyLock,
        Mutex,
    },
};

use tracing::error;

/// 把 betterncm 传进来的 C 字符串转成 `String`, 空指针返回空串
pub fn c_char_to_string(s: *const c_char) -> String {
    if s.is_null() {
        return String::new();
    }
    unsafe { CStr::from_ptr(s).to_string_lossy().into_owned() }
}

/// 在 FFI 边界内执行 `func`, 捕获其中的 panic 并返回 `fallback`
///
/// `extern "C"` 函数不允许 unwind 穿过边界, 未捕获的 panic 会直接终止进程,
/// 因此所有暴露给 betterncm 的入口都应该用它或 [`safe_call`] 包一层。
pub fn safe_call_or<F, T>(fallback: T, func: F) -> T
where
    F: FnOnce() -> T + panic::UnwindSafe,
{
    match panic::catch_unwind(func) {
        Ok(result) => result,
        Err(e) => {
            let message = e.downcast_ref::<&'static str>().map_or_else(
                || {
                    e.downcast_ref::<String>()
                        .map_or("未知类型的 Panic", |s| s.as_str())
                },
                |s| *s,
            );
            error!("一个 FFI 调用发生了 Panic: {message}");
            fallback
        }
    }
}

/// 在 FFI 边界内执行 `func`, 捕获其中的 panic 并返回 `T::default()`
///
/// 适用于以默认值（如空指针或错误码 `0`）表示兜底返回的 FFI 入口。
pub fn safe_call<F, T>(func: F) -> T
where
    F: FnOnce() -> T + panic::UnwindSafe,
    T: Default,
{
    safe_call_or(T::default(), func)
}

/// 用来存放返回值的缓冲区
///
/// betterncm 复制完我们的返回值后就直接丢弃了，完全没有释放内存，所以我们在 `dispatch`
/// 直接返回一个缓冲区
///
/// 如果 betterncm 未来更新了他们的代码，又尝试保留之前的指针，这里需要修正
///
/// 参见 <https://github.com/std-microblock/chromatic/blob/1b7eb7fdaa08de15e579c86dadb6ef848a72b6f1/src/v8NativeCalls.cpp#L585-L590>
static RETURN_BUFFER: LazyLock<Mutex<CString>> = LazyLock::new(|| Mutex::new(CString::default()));

/// 返回表示命令执行成功的空字符串指针。
///
/// 指向 `'static` 只读空串字面量，无需加锁或分配内存。
pub const fn return_ok() -> *mut c_char {
    c"".as_ptr().cast_mut()
}

/// 把非空错误信息放入返回缓冲区，并返回指向它的指针供 betterncm 读取。
///
/// 保证返回值始终为指向非空 C 字符串的指针：锁毒化、输入为空串或包含内部 `\0`
/// 时均回退为静态非空错误文本，避免与 [`return_ok`] 的空串语义冲突。
///
/// 返回的指针只在本次调用返回后、betterncm 读取它之前有效。由于 betterncm 会在
/// 函数返回后立刻把它复制成 V8 字符串，中间不存在重新进入原生 API 的机会，因此
/// 所有原生 API 共用这一个缓冲区是安全的。
pub fn return_error(value: &str) -> *mut c_char {
    if value.is_empty() {
        return c"unknown error".as_ptr().cast_mut();
    }

    let Ok(mut guard) = RETURN_BUFFER.lock() else {
        error!("RETURN_BUFFER 锁毒化");
        return c"RETURN_BUFFER lock poisoned".as_ptr().cast_mut();
    };

    match CString::new(value) {
        Ok(cstring) => {
            *guard = cstring;
            guard.as_ptr().cast_mut()
        }
        Err(e) => {
            error!("无法创建返回的 CString: {e}");
            c"invalid error message".as_ptr().cast_mut()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_cstr(ptr: *mut c_char) -> &'static str {
        assert!(!ptr.is_null(), "expected non-null C string pointer");
        unsafe { CStr::from_ptr(ptr) }
            .to_str()
            .expect("expected valid UTF-8 C string")
    }

    #[test]
    fn return_ok_is_empty_string() {
        assert_eq!(read_cstr(return_ok()), "");
    }

    #[test]
    fn return_error_preserves_message() {
        assert_eq!(read_cstr(return_error("decode failed")), "decode failed");
    }

    #[test]
    fn return_error_never_returns_empty_string() {
        assert_ne!(read_cstr(return_error("")), "");
        assert_ne!(read_cstr(return_error("bad\0msg")), "");
    }

    #[test]
    fn safe_call_or_returns_fallback_on_panic() {
        let ptr = safe_call_or(c"FFI call panicked".as_ptr().cast_mut(), || {
            panic!("boom");
        });
        assert_eq!(read_cstr(ptr), "FFI call panicked");
    }
}
