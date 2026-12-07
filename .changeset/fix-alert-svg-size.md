---
"frontend": patch
---

fix(ui): 修复 Alert 组件在网易云 V2 环境下 SVG 图标尺寸异常放大的问题

- 为 `.alert svg` 补充 `width: auto; height: auto;` 重置规则，防止宿主全局 `svg` 样式覆盖警告图标与关闭按钮图标尺寸。
