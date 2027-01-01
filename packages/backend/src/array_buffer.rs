//! 通过外部化 `ArrayBuffer` 接收前端写入的二进制命令负载。
//!
//! 原生按 `size` 分配缓冲区并交给 JS 回调直接填写，回调完成后冻结并零拷贝移出
//! 字节交给 `dispatcher` 解码。

use std::ffi::{
    c_int,
    c_void,
};

use cef_safe::{
    ArrayBufferOutcome,
    CefV8Value,
    ExternalArrayBuffer,
    cef_sys,
};
use tracing::{
    error,
    warn,
};

/// 单次传输允许的最大字节数（64 MiB）。
///
/// 限制单次缓冲区分配上限，防止异常大的正数 `size` 触发过量内存分配。
/// 负数与零值由 [`receive_bytes`] 分别拦截。
pub const MAX_TRANSFER_BYTES: usize = 64 * 1024 * 1024;

/// 校验尺寸参数并调用 JS 回调填充缓冲区，返回收到的字节。
///
/// # Safety
///
/// `size_ptr` 应指向有效的 `c_int`，`callback_ptr` 应指向有效的 V8 函数值。
pub unsafe fn receive_bytes(
    size_ptr: *mut c_void,
    callback_ptr: *mut c_void,
) -> Result<Vec<u8>, String> {
    if size_ptr.is_null() || callback_ptr.is_null() {
        return Err("空的 size 或 callback 指针".to_owned());
    }

    let raw_size = unsafe { *size_ptr.cast::<c_int>() };
    let Ok(size) = usize::try_from(raw_size) else {
        error!(raw_size, "二进制传输收到了负数的 size");
        return Err(format!("无效的传输大小: {raw_size}"));
    };
    if size == 0 || size > MAX_TRANSFER_BYTES {
        error!(
            size,
            max = MAX_TRANSFER_BYTES,
            "二进制传输的 size 超出允许范围"
        );
        return Err(format!(
            "传输大小超出允许范围: {size} (允许 1..={MAX_TRANSFER_BYTES})"
        ));
    }

    unsafe { run_transfer(size, callback_ptr.cast()) }
}

/// 将外部化缓冲区交给 JS 回调填写，冻结后取回内容。
///
/// # Safety
///
/// `callback_ptr` 必须是一个有效的 V8 函数值指针。
unsafe fn run_transfer(
    size: usize,
    callback_ptr: *mut cef_sys::_cef_v8value_t,
) -> Result<Vec<u8>, String> {
    // betterncm 以裸指针传入 V8Value 参数且不额外增加引用计数，此处接管该引用并在
    // 函数返回时释放，与上游生命周期对齐。
    let js_callback = match unsafe { CefV8Value::from_raw(callback_ptr) } {
        Ok(callback) => callback,
        Err(e) => {
            error!("包装 JS 回调失败: {e:?}");
            return Err("无效的 JS 回调".to_owned());
        }
    };

    let transfer = match ExternalArrayBuffer::new(size) {
        Ok(transfer) => transfer,
        Err(e) => {
            error!("创建外部 ArrayBuffer 失败: {e:?}");
            return Err(format!("创建外部 ArrayBuffer 失败: {e}"));
        }
    };

    // execute_function 会取得参数的所有权，克隆一份让 transfer 继续持有引用以便收尾
    let callback_result = js_callback.execute_function(None, vec![transfer.as_v8_value().clone()]);

    let ArrayBufferOutcome {
        bytes,
        neutered,
        released_by_cef: _,
    } = transfer.finish();

    if !neutered {
        warn!("ArrayBuffer 冻结失败, 泄漏缓冲区以避免悬垂指针");
    }

    if let Err(e) = callback_result {
        error!("执行 JS 回调失败: {e:?}");
        return Err(format!("执行 JS 回调失败: {e}"));
    }

    Ok(bytes)
}
