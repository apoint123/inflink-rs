---
"frontend": patch
---

fix: 修复歌曲时长晚于切歌事件到达时未更新的问题

- 歌曲时长在切歌后才就绪时，更新 `musicDuration`、派发 `timelineUpdate` 并复用已缓存封面重新派发 `songChange`，避免中断正在进行的封面下载。
