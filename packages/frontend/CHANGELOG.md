# Changelog

## 3.4.2

### Patch Changes

- fef189d: fix: 为封面图片获取增加超时控制
  
  - 为 `CoverManager.getCover()` 增加 8 秒超时，超时后记录警告并回退到仅使用封面 URL，避免请求卡住导致 `songChange` 一直阻塞。
- 80a09a4: fix(discord): 修复字段长度限制、本地歌曲链接、无时长曲目及重连冷却问题
  
  - 对超长或单字符曲目字段做截断与兼容处理，避免整条 Activity 更新被 Discord 拒绝。
  - 未匹配云端的本地歌曲回退到主页链接，修复无时长曲目不发送卡片、暂停状态重复发包以及重连冷却未按实际时间计算的问题。
- 686d877: fix: 修复歌曲时长晚于切歌事件到达时未更新的问题
  
  - 歌曲时长在切歌后才就绪时，更新 `musicDuration`、派发 `timelineUpdate` 并复用已缓存封面重新派发 `songChange`，避免中断正在进行的封面下载。
- 3ca5394: fix(v3): 修复冷启动较慢时获取 Redux Store 超时的问题
  
  - 等待 Redux Store 就绪后再扫描 `AudioPlayer`、`Bridge` 与存储模块，轮询期间每次重试 `dva-tool`，并扩展 `#root` Fiber 遍历查找与 30 秒超时。
- eb7bf36: perf(backend): 移除 env-filter 并切换 Release 优化级别至 z
  
  - 移除 `tracing-subscriber` 的 `env-filter` 特性及关联正则依赖（`regex-syntax`、`regex-automata`、`matchers`），在 `logger.rs` 中改用 `Targets` 与 `LevelFilter::TRACE` 过滤日志，不再解析 `RUST_LOG` 环境变量。
  - 将工作区 Release 配置的 `opt-level` 从 `3` 调整为 `"z"`，x64 / x86 后端 DLL 体积分别降至 `707 KiB` / `581 KiB`（双 DLL 合计 `2.98 MiB` → `1.26 MiB`，`-57.7%`），按发布流程打包的 `.plugin` 约 `795.2 KiB`。
- 5e91b6e: refactor(adapter): 将 V2/V3 适配器重构为引擎与驱动组合架构
  
  - 引入 `INcmDriver` 与 `DriverSignals` 契约，以统一的 `NcmAdapter` 组合具体版本驱动（`V2NcmDriver`、`V3NcmDriver`），替代原 `BaseNcmAdapter` 继承体系。
  - 将 `NcmEventAdapter` 托管、生命周期编排、播放状态机去重、时间线防串轨与节流、冷启动初始进度恢复、音量边界钳位及音频数据归一化统一收敛至 `NcmAdapter`，各版本驱动仅负责底层连接、只读状态提取、变更通知与原子控制命令。
- ee1d76c: refactor(ipc): 将前后端通信协议迁移至 Protobuf 与外部化 ArrayBuffer
  
  - 新增 `protocol/inflink.proto` 统一定义 `AppMessage`、`SmtcEvent`、`LogEntry` 等前后端通信契约，接入 `buf` / `protoc-gen-es`（`pnpm run gen:proto`）与 `protox` / `prost-build` 代码生成，并在 CI 中校验生成产物与运行 Rust 单元测试。
  - 将前后端命令下发、SMTC 事件回传与日志转发从 JSON 迁移为 Protobuf 二进制编解码并经外部化 `ArrayBuffer` 传输，移除 `dispatchWithArrayBuffer`、`CommandResult` 及生产依赖中的 `serde` / `serde_json`。
  - 统一原生命令入口 `dispatch(size, fillCallback)` 返回空串表示成功、非空串表示错误说明，并为 `ExternalArrayBuffer` 补充只读回传接口（`from_bytes` / `close`）。

## 3.4.1

### Patch Changes

- 237454f: fix(ui): 修复 Alert 组件在网易云 V2 环境下 SVG 图标尺寸异常放大的问题
  - 为 `.alert svg` 补充 `width: auto; height: auto;` 重置规则，防止宿主全局 `svg` 样式覆盖警告图标与关闭按钮图标尺寸。
- 2d7cd5e: fix(ui): 修复 Combobox 选择预设项或失焦时封面分辨率设置未保存的问题
  - 在 `Combobox` 选中选项、按 `Enter`、`Tab` 或外部点击失焦时，将最新值直接传入 `onBlur` 回调，避免同步读取父组件过期状态闭包导致未写入 `localStorage`。
  - 跟踪输入框焦点状态以覆盖按 `Tab` 切走焦点或 `Escape` 收起后失焦的提交场景，并避免 `Enter` 匹配预设项时重复触发 `onBlur`。
- 870ec2f: fix: 补充 `subApp.chunk` 的 hijack 规则以禁用子入口触发的内置 SMTC
  - 在 `manifest.json` 的 `hijacks[">=3.1.21"]` 中新增 `orpheus://orpheus/pub/hybrid/subApp.chunk` 匹配项，覆盖网易云 `subApp` 入口内的 `setSMTCEnable` 方法，避免子页面触发内置 SMTC 会话与插件产生双会话冲突。
- c9cf58d: fix: 为网易云版本检测增加多级兜底以避免返回 0.0.0
  - 在 `betterncm.ncm.getNCMVersion()` 不可用或返回占位值 `0.0.0` 时，依次通过 `legacyNativeCmder.call("update.getVersion", "core")`、`navigator.userAgent` 与 `localStorage` 中的 `CURRENT_VERSION` 兜底识别版本，并统一规范为三段版本号。
  - 全部探测失败时根据 `localStorage` 主题键推断兜底适配器版本，避免固定回退到 `v3` 导致 V2 客户端初始化异常。
- d639cea: fix: 修复页面隐藏时时间轴更新频率下降的问题
  - 将 `throttle` 的窗口判定改为比较调用时刻与上次执行时刻，不再使用 `setTimeout` 复位。
  - 页面隐藏时后台计时器节流不再拖长节流窗口，时间轴更新保持约 1 秒一次，避免与每秒到达的进度事件相位错开而降到约 2 秒一次。

## 3.4.0

### Minor Changes

- 3f40019: feat: 新增播放状态实时调试面板
  - 在设置页新增「调试面板」入口，支持通过悬浮窗口实时监控当前的播放器状态数据
  - 实时监听适配器事件，展示歌曲元数据、播放/暂停状态、时间线进度、播放模式与音量信息
  - 调试窗口支持自由拖拽移动与调整尺寸，适配日间/夜间主题，并提供字段值一键复制功能
- 51af393: feat: 支持点击系统媒体卡片的空白处把网易云音乐拉到前台

  原先通过 `MediaPlayer` 的自动 SMTC 与会话交互，而媒体框架会把自造的隐形窗口写进会话，激活会话会把一个不可见窗口置前，看不到任何变化。现改用`ISystemMediaTransportControlsInterop::GetForWindow`，把插件自己建的隐藏顶层窗口写进会话，并在该窗口的窗口过程里把网易云主窗口置于前台。
- b4a066c: perf: 封面数据从之前的 Base64 编解码改为直接传输二进制给后端，提升性能

### Patch Changes

- ca2480f: fix: 修复播放部分本地音频时无法正确获取播放进度的问题
  - 引入内部音轨唯一标识 `trackId`，修复因将十六进制哈希误当十进制解析而错误拦截底层进度事件（`PlayProgress`/`Seek`）的问题。
  - 新增 `isSameSong` 判定工具，并移除已废弃的 `isSameSongId`；修复连续播放无在线匹配的本地音频（`ncmId` 皆为 0）时切歌识别失效及总时长错误的问题。
  - 同步重构完善 V2/V3 适配器及 `useBackendConnection` 的本地音频识别与补发逻辑。
- 9d3a478: fix: 修复 SMTC 启动及开启时可能出现空白元数据的问题
  - 规范 SMTC 显示时序，确保元数据在启用 SMTC 之前派发，由前端统一处理 SMTC 可见性控制，避免未接收到曲目信息时在 SMTC 上展示空白元数据。
  - 后端 SMTC 会话与 Dispatcher 随页面常驻，禁用时仅隐藏 SMTC，后台持续静默更新播放元数据与状态，重新启用时立即可见当前曲目。
- 7fcde9d: chore: 移除设置 UI 中自定义的字体样式

## 3.3.0

### Minor Changes

- 7665b4e: feat: 发布 SMTC seek 进度范围 (#81)

### Patch Changes

- 8514ca0: fix: 歌曲切换后丢弃上一首歌曲的播放进度事件 (#82)
- 5b75ae4: refactor(ui): 使用自建轻量 UI 组件替代 MUI

## 3.2.11

### Patch Changes

- 4a27500: feat: 稳定公开 API

## 3.2.10

### Patch Changes

- 3d06936: fix: 修复一个在最新的网易云 v2 版本上意外提示不支持版本的 bug

## 3.2.9

### Patch Changes

- 5cfef80: fix: 修正简略信息功能的描述
- 3d7863e: feat: 优化不兼容的版本检测
- 775482d: feat: 添加自定义应用名功能

## 3.2.8

### Patch Changes

- beb1973: build: 修复一个构建问题

## 3.2.7

### Patch Changes

- 0f8ae0e: feat: 允许设置 Discord RPC 显示选项
- fea280f: refactor: 优化设置 UI

## 3.2.6

### Patch Changes

- a4bab7c: refactor: 略微解耦 SMTC 功能和 Discord RPC 功能以允许只开启 Discord RPC 而关闭 SMTC
- db8e97b: feat: 添加暂停时继续显示 Discord 活动的选项
- 4169d62: fix: 适配 v2 客户端的主题变化

## 3.2.5

### Patch Changes

- b2385ed: fix: 修复一个死锁问题

## 3.2.4

### Patch Changes

- f9f854f: feat(discord): 添加 Discord RPC 支持

## 3.2.3

### Patch Changes

- 09551d7: fix: 优化劫持内置 SMTC 函数的方法，同时适配 3.1.22

## 3.2.2

### Patch Changes

- 52ec511: feat: 添加内部日志功能，优化设置界面
- 2621ade: refactor: 简化对内置 SMTC 的处理

## 3.2.1

### Patch Changes

- d1fdbff: feat: 适配网易云音乐 v3.1.21

## 3.2.0

### Minor Changes

- e1de576: refactor(v3): 使用另一个模块来订阅进度更新以避免和其它插件冲突
- fd16ef6: feat: 添加设置音量的功能
- d9eaff5: feat: 暴露一些公共接口

### Patch Changes

- 3aa8fbb: feat: 停止播放功能
- 6de55fc: feat: 新增调整封面分辨率功能
- 3a9a849: feat(v3): 启动应用时自动恢复上次的播放进度
- 8c7f675: feat: 使用客户端缓存来加速封面获取
- b250440: refactor: 改进播客的数据获取
- 3e82695: refactor: 优化日志显示

## 3.1.2

### Patch Changes

- 78a0838: fix(app): 修正更新提示

## 3.1.1

### Patch Changes

- 5570eba: fix(meta): 添加缺失的扩展元数据

## 3.1.0

### Minor Changes

- a7d4e3f: build: 修改构建脚本以便兼容两个网易云版本

### Patch Changes

- 80b0ecb: feat: 为发布到插件商店做准备

## 3.0.0

### Major Changes

- 9cbc9be: feat: 添加对网易云音乐 v2 的支持

  基本实现了针对网易云音乐 v2 的支持

### Minor Changes

- 9cbc9be: feat: 在 SMTC 中添加歌曲 ID

  在 SMTC 的“流派”字段添加了当前播放歌曲的 ID，格式为 `NCM-{ID}`，可用于精确匹配歌曲

### Patch Changes

- 9cbc9be: fix: 修复了一个后端的内存泄漏问题

  实际上是由 betterncm 导致的

- 9cbc9be: docs: 添加 GEMINI.md 以指导 AI

## [2.2.0](https://github.com/apoint123/inflink-rs/compare/v2.1.0...v2.2.0) (2025-10-01)

### ✨ Features

- 添加一些网易云音乐的内部工具 ([ac50564](https://github.com/apoint123/inflink-rs/commit/ac50564ae30723f0642a101419aa38eca01220d2))
- 增强日志 ([f7655f6](https://github.com/apoint123/inflink-rs/commit/f7655f6481e7890cbd16326bce2e3de028894b60))

### 🚚 Chores

- 不让 biome 扫描 target 目录 ([98d3c45](https://github.com/apoint123/inflink-rs/commit/98d3c45b628d128c9d2e4db73226e950763608e9))
- 移除弃用的类型包 ([880d5aa](https://github.com/apoint123/inflink-rs/commit/880d5aaec1b6ae25b91c795783a224e854ab6f0f))
- **deps:** 更新依赖 ([2dfd5f6](https://github.com/apoint123/inflink-rs/commit/2dfd5f661984183fc9fdb22ded73c1e095db3b42))

### 📚 Documentation

- 更新 README 文档 ([25580d1](https://github.com/apoint123/inflink-rs/commit/25580d14905af3668c73ff89ddb01cd40a718a87))
- 添加 playing/setPlayingPosition 中 duration 负载的说明 ([c424daf](https://github.com/apoint123/inflink-rs/commit/c424daf24c17559a929b61a4648a9ee291fbe132))

### ♻️ Code Refactoring

- 简化跳转操作 ([c8dfabc](https://github.com/apoint123/inflink-rs/commit/c8dfabcc8aa2c6f28c89e3aaa027483bbe4b2128))
- 提高获取 store 的稳定性 ([e245354](https://github.com/apoint123/inflink-rs/commit/e2453541e898db1de60a3f9b4c73e1c391016633))
- 提高切换播放模式的响应速度 ([50dfa88](https://github.com/apoint123/inflink-rs/commit/50dfa8855d0d03572817f3cd2c88bcb1f9d62fb0))
- 统一存放各个 action ([a410d27](https://github.com/apoint123/inflink-rs/commit/a410d273ea0a5ef0c6685977812c1278edf8ca08))
- 移除重复代码 ([a13421e](https://github.com/apoint123/inflink-rs/commit/a13421ebed602f1e5e1afff1f761a3137fae71a7))
- 优化 waitForReduxStore 的可读性 ([7a082ea](https://github.com/apoint123/inflink-rs/commit/7a082ea5e8ad54189ab2ff38522141ae59b763ae))
- 优化事件监听 ([0844908](https://github.com/apoint123/inflink-rs/commit/0844908fef44b2b66234b941ed2595436b8ad651))
- 优化 cef-safe crate ([045d210](https://github.com/apoint123/inflink-rs/commit/045d21087cce864c32358ca8c6c4f61287cc41fe))
- 优化 SMTC 初始化时的可靠性 ([1c23ab6](https://github.com/apoint123/inflink-rs/commit/1c23ab663a5a214685a66f99db844d294a6f544e))
- **provider:** 使用 Redux dispatch 替换 dom 操作 ([44876dc](https://github.com/apoint123/inflink-rs/commit/44876dcb9c51742a543e96547f833ecc72bf316c))

### 🐛 Bug Fixes

- 播放完毕后不要暂停歌曲 ([c0983e9](https://github.com/apoint123/inflink-rs/commit/c0983e92baa05a9d396dc3312c7029304645f0cf))
- 从事件获取播放模式而不是 dom ([b6e5e3e](https://github.com/apoint123/inflink-rs/commit/b6e5e3ea8be6c2a002487dbfd4132f395814c6f0))
- 等待 store 变得可用而不是播放栏 ([c0510bf](https://github.com/apoint123/inflink-rs/commit/c0510bf83da2ebfebd1182a2b9efbe4db36833ff))
- 将默认日志级别修改为 warn ([2972a5a](https://github.com/apoint123/inflink-rs/commit/2972a5afeb62b57483b5803abbfab38cb8f9e56b))
- 向后端传递 URL 而不是 base64 字符串以提高性能 ([e3a50c6](https://github.com/apoint123/inflink-rs/commit/e3a50c635948efbdb3e5088ebbe7004ad3c5a323))
- 修复刚启动时点击播放按钮的 undefined 错误 ([2ea9458](https://github.com/apoint123/inflink-rs/commit/2ea94585eef70f61b12ae3868d8f9d5fda190b68))
- 修复关闭时未清理监听器的问题 ([ceb8e60](https://github.com/apoint123/inflink-rs/commit/ceb8e607559c7e63bc4b08703cecf5762662755a))
- 修复跳转问题 ([3bcf25f](https://github.com/apoint123/inflink-rs/commit/3bcf25f0c6ffd492f0dcaeac68a885fe0a5fdc24))
- 修正错误的上一首和下一首负载 ([4fc085d](https://github.com/apoint123/inflink-rs/commit/4fc085d5e2066dda248ab49dae8b69a8907b1dd9))
- 异步获取封面以避免阻塞 ([c724ca7](https://github.com/apoint123/inflink-rs/commit/c724ca764efc41ae168bf219079bf1cd7ceaee52))
- 暂停后立刻更新 ([c361337](https://github.com/apoint123/inflink-rs/commit/c3613376db22e8faaed73b0b076d4dbc7d713f8a))
- dispatch 切换模式的 action 时附带 triggerScene 以免造成错误 ([a2c7dbb](https://github.com/apoint123/inflink-rs/commit/a2c7dbb5d53501dcf8340cf08c04347afa3aef93))
- typo ([1f34540](https://github.com/apoint123/inflink-rs/commit/1f345400463f398151ec41ebac3fc3d938e3a0dc))

## [2.1.0](https://github.com/apoint123/inflink-rs/compare/v2.0.1...v2.1.0) (2025-09-28)

### 🚚 Chores

- 统一版本 ([0fc3ad4](https://github.com/apoint123/inflink-rs/commit/0fc3ad448309b0b3aec60ae54b42665815984272))
- 修复行尾问题 ([9e9811e](https://github.com/apoint123/inflink-rs/commit/9e9811e543c13a8239fa5a4ba68b8e0416c54b97))

### ✨ Features

- 检查更新功能 ([b438758](https://github.com/apoint123/inflink-rs/commit/b4387584bf5476216bdb515269f4fc90e3bac5e4))
- 使用按钮代替超链接 ([d60d9b8](https://github.com/apoint123/inflink-rs/commit/d60d9b81a30e7495314108d49feddf00bd2ed634))
- 使用更好的字体 ([5781997](https://github.com/apoint123/inflink-rs/commit/57819979d8fae793e9d4245ac2453795ba88c307))

### ♻️ Code Refactoring

- 改进 API 注册 ([faecffc](https://github.com/apoint123/inflink-rs/commit/faecffc6e43f68626e7747b4e5b5772c896150d8))
- 优化前后端的数据结构 ([704a839](https://github.com/apoint123/inflink-rs/commit/704a83996088fee05d6b37ab2a56d2bc8abdf0cc))
- 优化日志记录 ([88f9abd](https://github.com/apoint123/inflink-rs/commit/88f9abd28a88d52fde8e6551661d78a856c58803))

### 2.0.1 (2025-09-27)

### ♻️ Code Refactoring

- 精简入口文件 ([8779678](https://github.com/apoint123/inflink-rs/commit/8779678fca47f9bc47d5d9c1de401b180ea48de5))
- 清理无用的代码 ([5b98037](https://github.com/apoint123/inflink-rs/commit/5b980378efec4595d8ae92ac8daff0260827b27b))
- 去掉复杂的声明合并 ([6b1bcb7](https://github.com/apoint123/inflink-rs/commit/6b1bcb787f0b4de5c8396cdffccdce4139bcc4d4))
- 实现回调式更新 ([a0624a3](https://github.com/apoint123/inflink-rs/commit/a0624a326cc083ec48e3c8faf5fb13081fa34ecd))
- 实现原生后端 ([6b81822](https://github.com/apoint123/inflink-rs/commit/6b81822fee247223e1910ba33a543d2d438fd561))
- 移除本就没有的网易云音乐 v2 支持，并优化随机和循环播放模式的设置 ([a5b115a](https://github.com/apoint123/inflink-rs/commit/a5b115a00e08efb66866471e12cf12c61b841a59))
- 优化前后端的事件传递和日志记录 ([9617e47](https://github.com/apoint123/inflink-rs/commit/9617e47ef871e3312b6cc8c004f2e4f0403b6db7))
- 整理代码 ([8ee9828](https://github.com/apoint123/inflink-rs/commit/8ee9828448df27fd0a2c2c6ed87e7a08985cd470))
- 整理代码，删除无用代码，更新依赖 ([c8026ca](https://github.com/apoint123/inflink-rs/commit/c8026ca0362a41181624a5d4b292ae12def28dc5))
- 整理类型定义文件 ([0d90ba1](https://github.com/apoint123/inflink-rs/commit/0d90ba18c0fd25cc8084df7505f70433ccf488b5))
- 重构和 cef 回调交互的部分 ([c7d8602](https://github.com/apoint123/inflink-rs/commit/c7d860265d68d8f3b41c910fae2868abead8ebf6))
- **backend:** 优化安全性 ([79fe394](https://github.com/apoint123/inflink-rs/commit/79fe3947ef733268632af67dde2444dad77c4d5e))

### 🚚 Chores

- 创建工作区 ([e7a9379](https://github.com/apoint123/inflink-rs/commit/e7a9379b6ca0bb79d954b318c88e310c91994674))
- 更新依赖 ([3736b6a](https://github.com/apoint123/inflink-rs/commit/3736b6a0079d05f41d1de71b47c2bf41b1830966))
- 加入约定式提交 ([b7f8e69](https://github.com/apoint123/inflink-rs/commit/b7f8e6928251657ff418ffa7af034ee06e35d921))
- 添加更新日志 ([7eb7362](https://github.com/apoint123/inflink-rs/commit/7eb73629c300246a5ed242ca36188d45794e09e5))
- 添加提交类别 ([f7e028a](https://github.com/apoint123/inflink-rs/commit/f7e028a28c883a5a35e3db4ece16b773a1cf0535))
- 修改协议类型 ([fd67d20](https://github.com/apoint123/inflink-rs/commit/fd67d20fc6b1bd370ef9a96c3ff7eb1401967e19))
- 修正 biome 配置 ([afe8a1f](https://github.com/apoint123/inflink-rs/commit/afe8a1f43c3b9d39d6177ddd9767a2fafecf71a5))

## 1.0.0 (2025-07-22)

发布第一个版本
