# AI 开发助手行为准则

本文件是 InfLink-rs 项目的架构说明与开发规范，供 AI 开发助手作为上下文参考。

## 一、项目概述

**项目名称**：InfLink-rs

**项目简介**：
InfLink-rs 是一个为**网易云音乐**桌面客户端（基于 BetterNCM 插件框架）设计的插件，核心目标是打通网页版网易云客户端与 Windows 原生系统之间的桥梁。

项目采用 **TypeScript**（运行在客户端的 Chromium 环境中）与 **Rust**（运行于原生后端）的混合架构，从而实现原生的**系统媒体传输控件（SMTC）**集成：用户可以使用硬件媒体键控制播放、在 Windows 音量/媒体浮层中查看曲目信息，并可将播放状态同步到 **Discord Rich Presence（RPC）**。

### 主要功能

- **系统媒体传输控件（SMTC）集成**
  - **媒体键支持**：使用硬件上的播放、暂停、停止、上一首、下一首按键控制网易云客户端。
  - **原生 Windows 浮层**：在 Windows 音量/媒体浮层中显示当前歌曲标题、艺术家、专辑及高分辨率封面。
  - **时间轴同步**：与 Windows 界面同步播放进度条与时长，并支持从系统 UI 直接跳转进度。
  - **播放模式控制**：可直接从系统控件切换随机播放与循环模式。
- **Discord Rich Presence**
  - 自动更新 Discord 状态，展示当前播放的歌曲、艺术家与专辑。
  - 在 Discord 个人资料活动中显示专辑封面与进度条。
  - 提供「Listen」按钮，跳转到歌曲链接。
- **版本兼容（适配器）**
  - 内置 `v2adapter` 与 `v3adapter`，兼容不同版本/渲染引擎的网易云客户端（Legacy V2 与基于 React 的 V3）。
- **可配置 UI**
  - 在 BetterNCM 中提供设置面板。
  - 可开关 SMTC 与 Discord 功能、调整封面分辨率、管理日志级别。

## 二、工作原理

项目采用网易云前端（Chromium/V8）与原生后端（Rust）之间的双向通信架构。

### A. 前端层（TypeScript/React）

1. **状态提取（适配器）**：核心逻辑依赖 `v2/adapter.ts` 与 `v3/adapter.ts`，这些模块会把自己注入到网易云客户端内部。
   - **V3 适配器**：遍历 React Fiber 树，或使用内部 `dva` 工具定位 Redux store。通过订阅状态变更来检测切歌、音量变化与播放状态。
   - **V2 适配器**：与更老的混淆 API 端点（`playerInstance.KJ`）及不同的 Redux store 交互。
2. **事件监听**：适配器监听网易云内部的特定事件（进度更新、跳转操作），并归一化为标准的 `SongInfo` / `TimelineInfo` 格式。
3. **SMTC 显示决策**：`useBackendConnection` 是"媒体卡片何时亮起"的唯一决策者。`activateSmtcIfNeeded()` 是全项目唯一发出 `EnableSmtc` 的收口。约束细则见下方 D 节。

### B. 原生桥梁（FFI 与 CEF）

1. **通信**：前端通过 `NativeBackend.ts` 调用 `ffi.rs` 暴露的原生函数与后端通信。
2. **线程安全**：`task.rs` 实现了在特定 CEF（Chromium Embedded Framework）线程（具体为 Renderer 线程）上执行 Rust 闭包的机制，确保 V8 上下文操作是线程安全的。
3. **V8 互操作**：`v8.rs` 负责 Rust 与 JavaScript 字符串/对象之间的数据类型转换。

### C. 后端层（Rust）

1. **SMTC 核心**：`smtc_core.rs` 驱动 Windows 系统媒体传输控件，其
   `SystemMediaTransportControls` 实例通过
   `ISystemMediaTransportControlsInterop::GetForWindow` 获取，并绑定到一个隐藏的顶层窗口上；
   该窗口由 `smtc_window.rs` 在自己的线程中创建（同时创建该窗口所需的消息泵）。
   - 后端是纯转发的中间人，不做任何业务决策：`EnableSmtc` / `DisableSmtc` 是字面量开关（直接 `SetIsEnabled`），元数据/时间线/播放状态/播放模式原样写入会话。
   - SMTC 会话随 dispatcher 常驻，由元数据更新或 `EnableSmtc` 懒创建（`DisableSmtc` 在会话不存在时跳过、不创建）；`DisableSmtc` 只隐藏卡片、不销毁会话，隐藏期间各 `update_*` 不检查启用状态、照常写入，因此重新启用时展示的就是当前歌曲。
   - 为 Windows 媒体按键设置事件处理器：按键被按下时触发回调，向前端发送消息以执行命令（如 `adapter.play()`）。回调（`GLOBAL_CALLBACK`）是页面级资源，不随会话禁用注销——隐藏的会话本来就不会收到系统派发的按键。
   - 将媒体会话绑定到插件自己的窗口，正是「点击媒体卡片空白区域可将网易云音乐带到前台」的原因：系统会激活会话中记录的窗口，而该窗口过程会把激活转发给应用主窗口。
   - 显示时序的职责划分与约束见下方 D 节。
2. **Discord RPC**：`discord.rs` 运行后台线程连接 Discord IPC，接收元数据/时间轴负载并更新用户活动状态，包含连接重试与防抖处理以避免触发速率限制。

### D. SMTC 显示时序约定

以下决策是前后端的职责边界，改动相关代码时不得破坏：

1. **后端零决策**：`EnableSmtc` / `DisableSmtc` 是字面量开关，后端不校验、不持有决策状态。
2. **元数据先于可见性**：前端保证发出 `EnableSmtc` 时，当前歌的元数据必已送达后端（songChange 送达后按需开启，或经 `getResolvedCurrentSongInfo()` 补发后开启）。新增任何需要亮卡片的触发点时，必须汇入 `activateSmtcIfNeeded()` 收口，禁止另行直接发送 `EnableSmtc`。
3. **会话常驻 + 隐藏期跟进**：`DisableSmtc` 只隐藏卡片；隐藏期间元数据/时间线照常写入是"重新开启立即显示当前歌"的前提。不要为 `update_*` 恢复启用状态检查，也不要在禁用时销毁会话或终止 dispatcher。
4. **补发元数据仅作边界兜底**：`getResolvedCurrentSongInfo()` 只在送达记录与当前歌不一致时触发（如歌曲恢复早于监听器挂载的竞态），常规开关路径不补发。
5. **不引入新的就绪信号**：`songChange` 事件 + `getCurrentSongInfo()` 查询已覆盖全部时机——网易云播放栏的挂载实测与适配器依赖的曲目恢复落在同一时刻（两者都等待播放器状态恢复进 Redux store），不存在更早或更稳的第三方信号，无需添加 `playerReady` 之类的事件。

## 三、技术栈

**前端：**

- **语言**：TypeScript
- **框架**：React
- **构建工具**：Vite
- **目标环境**：Chromium（CEF）/ BetterNCM

**原生后端：**

- **语言**：Rust
- **Windows API**：`windows` crate（媒体控件使用 WinRT/UWP 集成）
- **浏览器集成**：`cef-sys`（CEF 的原始绑定）、`cef-safe`（自定义 V8 封装）
- **Discord 集成**：`discord-rich-presence` crate
- **工具库**：`serde`（序列化）、`tracing`（日志）、`anyhow`（错误处理）

## 四、项目技术栈与环境

- **核心框架**：React + Chromium Embedded Framework
- **包管理器**：pnpm（不要使用 npm 或其他包管理器）
- **构建命令**：`pnpm build`
- **前端开发（HMR）**：`pnpm dev` 启动 Vite dev server + React Fast Refresh（默认 `http://localhost:5135`，支持环境变量 `INFLINK_DEV_PORT`；dev server 只放行网易云页面的 Origin，可用 `INFLINK_DEV_ORIGIN` 覆盖），由 `inflinkHmrBootstrap` 插件在启动时编译 Rust debug DLL 并复制到插件目录（`SKIP_RUST=1` 跳过编译、直接复制现有 DLL），并自动生成引导脚本与 dev 专用 manifest（`noDevReload` 关闭 BetterNCM 的整页重载，加上移除 app.html CSP 的 hijack 规则；写入 `BETTERNCM_PLUGIN_PATH` 指向的目录，默认 `C:/betterncm/plugins_dev/InfLink-rs`，不影响仓库 manifest）。入口 `index.tsx` 导出 `mount(plugin, element)`：dev 下由引导脚本跨源加载入口模块后直接调用（显式依赖注入，模块顶层不引用 loader 注入的裸 `plugin` 全局）；生产构建则基于 `!import.meta.env.DEV` 走 loader 的 load 事件生命周期，dev/prod 共享同一份渲染逻辑。**引导脚本必须同步注册 onConfig 并立即 resolve、入口后台加载**：BetterNCM loader 在 AsyncFunction resolve 后才把 inject 推入 `injects`，且插件管理器面板挂载时会立即求值并永久缓存所有插件的 `haveConfigElement()`，若等待入口加载完成再 resolve 会导致面板缓存“无设置页”而永久禁用入口。组件级修改由 React Fast Refresh 毫秒级热更且保持状态；只被组件引用的工具模块与 hooks 会随组件热更（模块副作用重跑），其余非组件模块改动由 Vite 整页 reload。**DLL 与 hijack 的生效时机**：客户端占用 DLL 时复制会失败并只打印警告、不会重试，需退出客户端后重新运行 `pnpm dev`；hijack 规则只在客户端启动时注册，改规则或从 `pnpm build` 切回 `pnpm dev` 后都需完全重启客户端。
- **构建插件体系**：Vite 插件及辅助构建脚本集中维护于 `packages/frontend/plugins/`，统一从 `index.ts` 导入：
  - `inflink-hmr-bootstrap.ts`：开发环境 HMR 引导脚本生成、dev manifest 注入及 debug DLL 复制；
  - `betterncm-builder.ts`：生产打包时 Rust release 编译、`dist` 产物补全与 BetterNCM 插件目录全量同步；
  - `constants.ts`：集中管理前端/根目录路径、插件目录、HMR 端口与 Origin、hijack 规则；
  - `rust.ts`：维护架构表（`RUST_TARGETS`）并提供 Rust 双架构编译（`buildRust`）与 DLL 复制（`copyDlls`）通用函数。
- **生产构建**：`pnpm build` 编译 Rust（`SKIP_RUST=1` 跳过）并构建前端，产物**总是同步到插件目录**（会覆盖 dev 引导产物，下次 `pnpm dev` 再生成）。
- **远程调试**：网易云客户端可用 `--remote-debugging-port=<端口>` 参数启动，再通过 CDP（Chromium DevTools Protocol）连接调试；传参启动前先检查该端口是否已被占用；发送 CDP 命令优先使用 Node.js 自带的 `WebSocket`，不可用时再自行寻找其他方式。

## 五、代码风格与规范

### 1. Chromium Embedded Framework 框架特性规范

- **固定的环境**：此插件固定运行在 Chromium 91.2.2.0 上，必须使用支持的最新的 JS 语法、方法等，尽可能遵循支持范围内的最佳实践，无需考虑其他浏览器的兼容性。避免使用较新的、不支持的方法或 CSS 样式等。
- **原生桥梁**：全局环境中存在 `window.channel`，网易云音乐客户端使用它来进行前后端通信，`legacyNativeCmder` 或 v3 特有的 bridge 模块是对其的高层封装。更多注意事项参考 `global.d.ts`。

### 2. BetterNCM 环境相关

- **顶层 await**：BetterNCM 会将编译后的 JS 代码放在异步函数中，于网易云音乐的主页面（网易云音乐是一个单页应用）执行，因此你可以使用顶层 await 或者其他可以在异步函数体内使用的语法。
- **文件系统 API**：BetterNCM 向全局的 `betterncm.fs` 下注入了文件系统相关的 API，因此你可以在浏览器环境中直接操作用户电脑上的文件，详情参考 `betterncm.d.ts`。
- **全局 React 实例**：网易云使用的 React 版本 16.14 较旧，一般建议手动打包一个 React 进去以便和新的 UI 库兼容。除非不需要任何较新的 UI 库，此时才应该使用全局的 React 实例。

### 3. 逆向相关

由于此项目是一个注入到网易云音乐内的插件，因此不可避免地要进行逆向工程。需要理解网易云内部模块或原生调用时，由 AI 自主分析项目现有适配器、类型定义、客户端已加载的脚本及其调用链，并通过断点、日志和最小化实验验证。明确区分已证实的行为与待验证的推断，禁止随意猜测逆向细节。只有缺少关键资料或访问条件、无法继续判断时，才向用户提出具体问题。

访问网易云内部的对象或方法时，必须判空、使用可选链或空值合并操作符。定义 TS 类型时，尽量声明为可空的，除非它确实不可能不存在。

## 六、测试与端到端验证

### 1. 测试体系与目录隔离

- **单元与前端竞态集成测试**：
  - 前端使用 `packages/frontend/vitest.config.ts` 验证 `useBackendConnection` 的显示时序与竞态不变量。
  - 后端使用 `cargo test -p backend` 运行各模块单测及无 CEF 依赖的 WinRT 隐藏 SMTC 会话回归。
- **跨进程与真机端到端测试（`packages/e2e`）**：
  - `gsmtc-probe`（`packages/e2e/src/`）提供 `snapshot`、`wait`、`record`、`cmd`、`window` 子命令。
  - Node 侧工具位于 `packages/e2e/lib/`：`cdp.ts`（原生 `WebSocket` CDP 客户端）、`discord-mock.ts`（`\\.\pipe\discord-ipc-0` Mock 服务端）、`probe.ts`（`gsmtc-probe` 封装）和 `ncm-launcher.ts`（网易云查找、端口检查及远程调试启动）。

### 2. 常用命令

- `pnpm test:unit`：运行前端 `vitest` 与后端 `cargo test -p backend`。
- `pnpm test:e2e:self`：构建 `gsmtc-probe` 并运行无需网易云客户端的自测（探测 CLI、Mock IPC 帧协议、查找器与端口检测）。
- `pnpm launch:ncm`：查找网易云音乐，检测端口占用，带 `--remote-debugging-port` 启动（支持 `--check`、`--port <num>`、`--no-wait`）。
- `pnpm probe:e2e <snapshot|wait|record|cmd|window> [args]`：单独调用 `gsmtc-probe` 探测当前系统 GSMTC 会话与隐藏窗口。
- `pnpm test:e2e` / `pnpm test:e2e:stability` / `pnpm test:e2e:all`：运行真机冒烟、稳定性及串行全量 E2E（默认连接端口 `9222`，可通过 `NCM_CDP_PORT` 覆盖；端口不可达时自动跳过）。
