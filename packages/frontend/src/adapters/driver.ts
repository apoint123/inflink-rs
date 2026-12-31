import type {
	AudioDataInfo,
	PlaybackStatus,
	PlayMode,
	SongInfo,
	VolumeInfo,
} from "@/types/api";
import type { OrpheusCommand } from "@/types/global";

/**
 * 适配器引擎注入给版本驱动的状态失效通知回调。
 * 驱动在底层数据源变更时仅触发对应信号，不直接处理状态比对与事件派发。
 */
export interface DriverSignals {
	/** 通知引擎当前曲目可能变化；返回 `false` 表示读取遇到未同步瞬态，驱动应保留旧快照待后续重试 */
	invalidateSong(): boolean;
	invalidatePlayMode(): void;
	invalidatePlayState(): void;
	invalidateVolume(patch?: Partial<VolumeInfo>): void;
}

/**
 * 网易云客户端版本驱动接口。
 * 负责封装各版本客户端的模块发现、只读状态读取、变更信号订阅与原子控制命令。
 */
export interface INcmDriver {
	/**
	 * 运行期播放状态的权威来源：
	 * - `"store"`：由驱动通过 `invalidatePlayState` 通知引擎拉取 `getPlaybackStatus()`
	 * - `"nativeEvent"`：初始化时拉取一次 `getPlaybackStatus()`，运行期由原生 `PlayState` 事件驱动
	 */
	readonly playStateSource: "store" | "nativeEvent";

	/** 调用 `pause()` 时是否在指令下发前先将引擎状态切换为 `"Paused"` */
	readonly optimisticPause?: boolean;

	/** 查找客户端内部模块与状态源，完成底层连接初始化 */
	connect(): Promise<void>;

	/** 注册版本专属的状态变化监听器，通过 `signals` 通知引擎 */
	subscribe(signals: DriverSignals): void;

	/** 清理所有底层订阅与资源 */
	disconnect(): void;

	/** 返回供 `NcmEventAdapter` 绑定原生音频事件的命令通道，返回 `undefined` 时回退到全局通道 */
	getEventCommander(): OrpheusCommand | undefined;

	/** 读取当前播放曲目元数据；内部状态尚未同步时可抛出 `InconsistentStateError` */
	getCurrentSongInfo(): SongInfo | null;

	/** 读取当前播放模式 */
	getPlayMode(): PlayMode;

	/** 读取当前播放状态 */
	getPlaybackStatus(): PlaybackStatus;

	/** 读取当前音量与静音状态；底层尚未就绪时返回 `null` */
	getVolumeInfo(): VolumeInfo | null;

	/**
	 * 可选：查询指定轨道上次持久化的播放进度（单位毫秒）。
	 * 引擎在初始化后首次进入有效曲目时调用一次，用于恢复冷启动初始进度。
	 */
	getSavedPlaybackPosition?(trackId: string): Promise<number | null>;

	/** 客户端是否支持内置 SMTC 控制 */
	hasNativeSmtcSupport(): boolean;

	/** 开关客户端内部日志输出 */
	setInternalLogging(enabled: boolean): void;

	/** 开启底层 PCM 音频数据流，并将帧数据转发给回调 */
	startAudioData(onData: (data: AudioDataInfo | AudioDataInfo[]) => void): void;

	/** 停止底层 PCM 音频数据流 */
	stopAudioData(): void;

	play(): void;
	pause(): void;
	nextSong(): void;
	previousSong(): void;
	seekTo(positionMs: number, durationMs: number): void;
	applyPlayMode(mode: PlayMode): void;
	setVolume(clampedLevel: number): void;
	toggleMute(currentMuted: boolean): void;
}
