---
"frontend": patch
---

fix(v3): 修复冷启动较慢时获取 Redux Store 超时的问题

- 等待 Redux Store 就绪后再扫描 `AudioPlayer`、`Bridge` 与存储模块，轮询期间每次重试 `dva-tool`，并扩展 `#root` Fiber 遍历查找与 30 秒超时。
