---
"frontend": patch
---

perf(backend): 移除 env-filter 并切换 Release 优化级别至 z

- 移除 `tracing-subscriber` 的 `env-filter` 特性及关联正则依赖（`regex-syntax`、`regex-automata`、`matchers`），在 `logger.rs` 中改用 `Targets` 与 `LevelFilter::TRACE` 过滤日志，不再解析 `RUST_LOG` 环境变量。
- 将工作区 Release 配置的 `opt-level` 从 `3` 调整为 `"z"`，x64 / x86 后端 DLL 体积分别降至 `707 KiB` / `581 KiB`（双 DLL 合计 `2.98 MiB` → `1.26 MiB`，`-57.7%`），按发布流程打包的 `.plugin` 约 `795.2 KiB`。
