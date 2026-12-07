---
"frontend": patch
---

fix(ui): 修复 Combobox 选择预设项或失焦时封面分辨率设置未保存的问题

- 在 `Combobox` 选中选项、按 `Enter`、`Tab` 或外部点击失焦时，将最新值直接传入 `onBlur` 回调，避免同步读取父组件过期状态闭包导致未写入 `localStorage`。
- 跟踪输入框焦点状态以覆盖按 `Tab` 切走焦点或 `Escape` 收起后失焦的提交场景，并避免 `Enter` 匹配预设项时重复触发 `onBlur`。
