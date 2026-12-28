---
"frontend": patch
---

fix: 为封面图片获取增加超时控制

- 为 `CoverManager.getCover()` 增加 8 秒超时，超时后记录警告并回退到仅使用封面 URL，避免请求卡住导致 `songChange` 一直阻塞。
