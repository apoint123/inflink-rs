---
"frontend": patch
---

refactor(ipc): 将前后端通信协议迁移至 Protobuf 与外部化 ArrayBuffer

- 新增 `protocol/inflink.proto` 统一定义 `AppMessage`、`SmtcEvent`、`LogEntry` 等前后端通信契约，接入 `buf` / `protoc-gen-es`（`pnpm run gen:proto`）与 `protox` / `prost-build` 代码生成，并在 CI 中校验生成产物与运行 Rust 单元测试。
- 将前后端命令下发、SMTC 事件回传与日志转发从 JSON 迁移为 Protobuf 二进制编解码并经外部化 `ArrayBuffer` 传输，移除 `dispatchWithArrayBuffer`、`CommandResult` 及生产依赖中的 `serde` / `serde_json`。
- 统一原生命令入口 `dispatch(size, fillCallback)` 返回空串表示成功、非空串表示错误说明，并为 `ExternalArrayBuffer` 补充只读回传接口（`from_bytes` / `close`）。
