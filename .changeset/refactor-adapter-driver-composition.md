---
"frontend": patch
---

refactor(adapter): 将 V2/V3 适配器重构为引擎与驱动组合架构

- 引入 `INcmDriver` 与 `DriverSignals` 契约，以统一的 `NcmAdapter` 组合具体版本驱动（`V2NcmDriver`、`V3NcmDriver`），替代原 `BaseNcmAdapter` 继承体系。
- 将 `NcmEventAdapter` 托管、生命周期编排、播放状态机去重、时间线防串轨与节流、冷启动初始进度恢复、音量边界钳位及音频数据归一化统一收敛至 `NcmAdapter`，各版本驱动仅负责底层连接、只读状态提取、变更通知与原子控制命令。
