---
"frontend": patch
---

fix: 补充 `subApp.chunk` 的 hijack 规则以禁用子入口触发的内置 SMTC

- 在 `manifest.json` 的 `hijacks[">=3.1.21"]` 中新增 `orpheus://orpheus/pub/hybrid/subApp.chunk` 匹配项，覆盖网易云 `subApp` 入口内的 `setSMTCEnable` 方法，避免子页面触发内置 SMTC 会话与插件产生双会话冲突。
