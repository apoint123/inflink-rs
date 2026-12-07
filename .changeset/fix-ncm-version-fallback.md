---
"frontend": patch
---

fix: 为网易云版本检测增加多级兜底以避免返回 0.0.0

- 在 `betterncm.ncm.getNCMVersion()` 不可用或返回占位值 `0.0.0` 时，依次通过 `legacyNativeCmder.call("update.getVersion", "core")`、`navigator.userAgent` 与 `localStorage` 中的 `CURRENT_VERSION` 兜底识别版本，并统一规范为三段版本号。
- 全部探测失败时根据 `localStorage` 主题键推断兜底适配器版本，避免固定回退到 `v3` 导致 V2 客户端初始化异常。
