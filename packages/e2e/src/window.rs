//! Win32 会话窗口枚举与激活验证。

use serde::Serialize;
use windows::{
    Win32::{
        Foundation::{
            HWND,
            LPARAM,
            WPARAM,
        },
        UI::WindowsAndMessaging::{
            EnumWindows,
            GetClassNameW,
            GetForegroundWindow,
            GetWindowTextW,
            GetWindowThreadProcessId,
            SendMessageW,
            WA_ACTIVE,
            WM_ACTIVATE,
        },
    },
    core::BOOL,
};

use crate::cli::WindowArgs;

/// 单个 Win32 窗口信息。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    pub hwnd: usize,
    pub pid: u32,
    pub class_name: String,
    pub title: String,
}

/// `window` 子命令输出结构。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowCheckOutput {
    pub count: usize,
    pub windows: Vec<WindowInfo>,
    pub main_windows: Vec<WindowInfo>,
    pub foreground_before: usize,
    pub foreground_after: Option<usize>,
    pub activated_main: Option<bool>,
}

/// 枚举匹配的 SMTC 隐藏窗口与宿主主窗口，并按需发送 `WM_ACTIVATE`。
pub fn check(args: &WindowArgs) -> WindowCheckOutput {
    let all = enum_top_level_windows();
    let matches_class = |w: &WindowInfo, target: &str| {
        w.class_name == target && args.pid.is_none_or(|pid| w.pid == pid)
    };

    let windows: Vec<WindowInfo> = all
        .iter()
        .filter(|w| matches_class(w, &args.class_name))
        .cloned()
        .collect();
    let main_windows: Vec<WindowInfo> = all
        .iter()
        .filter(|w| matches_class(w, &args.main_class_name))
        .cloned()
        .collect();

    // SAFETY: GetForegroundWindow 无前置指针参数，返回当前前台 HWND 或空句柄。
    let foreground_before = unsafe { GetForegroundWindow() }.0 as usize;

    let (foreground_after, activated_main) = if args.activate {
        windows
            .first()
            .map_or((Some(foreground_before), Some(false)), |target| {
                let hwnd = HWND(target.hwnd as *mut _);
                // SAFETY: target.hwnd 来自刚枚举得到的顶层窗口，向其同步发送标准 WM_ACTIVATE。
                unsafe {
                    SendMessageW(
                        hwnd,
                        WM_ACTIVATE,
                        Some(WPARAM(WA_ACTIVE as usize)),
                        Some(LPARAM(0)),
                    );
                }
                // SAFETY: 读取激活调用后的前台窗口句柄。
                let after = unsafe { GetForegroundWindow() }.0 as usize;
                let is_main = main_windows.iter().any(|w| w.hwnd == after);
                (Some(after), Some(is_main))
            })
    } else {
        (None, None)
    };

    WindowCheckOutput {
        count: windows.len(),
        windows,
        main_windows,
        foreground_before,
        foreground_after,
        activated_main,
    }
}

fn enum_top_level_windows() -> Vec<WindowInfo> {
    let mut results: Vec<WindowInfo> = Vec::new();
    let ptr = (&raw mut results).cast::<()>();
    // SAFETY: callback 仅在 EnumWindows 同步调用期间借用 results，不会跨线程或逃逸。
    unsafe {
        let _ = EnumWindows(Some(enum_callback), LPARAM(ptr as isize));
    }
    results
}

unsafe extern "system" fn enum_callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let results_ptr = lparam.0 as *mut Vec<WindowInfo>;
    if results_ptr.is_null() {
        return BOOL(0);
    }

    let class_name = read_window_class(hwnd);
    let title = read_window_title(hwnd);
    let mut pid = 0_u32;
    // SAFETY: hwnd 来自 EnumWindows，pid 为有效的栈上输出变量。
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&raw mut pid));
        (*results_ptr).push(WindowInfo {
            hwnd: hwnd.0 as usize,
            pid,
            class_name,
            title,
        });
    }
    BOOL(1)
}

fn read_window_class(hwnd: HWND) -> String {
    let mut buf = [0_u16; 256];
    // SAFETY: buf 容量明确传入 GetClassNameW。
    let len = unsafe { GetClassNameW(hwnd, &mut buf) };
    String::from_utf16_lossy(&buf[..len as usize])
}

fn read_window_title(hwnd: HWND) -> String {
    let mut buf = [0_u16; 512];
    // SAFETY: buf 容量明确传入 GetWindowTextW。
    let len = unsafe { GetWindowTextW(hwnd, &mut buf) };
    String::from_utf16_lossy(&buf[..len as usize])
}
