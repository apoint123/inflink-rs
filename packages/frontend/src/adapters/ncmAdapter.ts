import type { INcmAdapter } from "@/adapters/adapter";
import type { DriverSignals, INcmDriver } from "@/adapters/driver";
import { PlayModeController } from "@/adapters/playModeController";
import type {
	AudioDataInfo,
	CoverInfo,
	PlaybackEventMap,
	PlaybackStatus,
	PlayMode,
	RepeatMode,
	SongInfo,
	TimelineInfo,
	VolumeInfo,
} from "@/types/api";
import { InconsistentStateError } from "@/types/errors";
import {
	CoverManager,
	isSameSong,
	NcmEventAdapter,
	type ParsedEventMap,
	type TypedEventListenerOrEventListenerObject,
	TypedEventTarget,
	throttle,
} from "@/utils";
import logger from "@/utils/logger";

type AudioDataListener = TypedEventListenerOrEventListenerObject<
	PlaybackEventMap,
	"audioDataUpdate"
>;

/**
 * 网易云音乐适配器核心引擎。
 *
 * 组合具体版本的 `INcmDriver`，统一管理播放状态机、封面解析管线、
 * 原生音频进度防串轨与节流、初始进度恢复以及对外 `PlaybackEventMap` 派发。
 */
export class NcmAdapter
	extends TypedEventTarget<PlaybackEventMap>
	implements INcmAdapter
{
	private readonly driver: INcmDriver;
	private readonly coverManager = new CoverManager();
	private readonly playModeController = new PlayModeController();

	private eventAdapter: NcmEventAdapter | null = null;
	private disposed = false;

	private playState: PlaybackStatus = "Paused";
	private musicDuration = 0;
	private musicPlayProgress = 0;
	private volume = 1.0;
	private isMuted = false;
	private resolutionSetting = "500";

	private lastDispatchedSongId: string | number | null = null;
	private lastDispatchedCoverUrl: string | undefined = undefined;
	private currentTrackId: string | null = null;
	private currentSongInfo: SongInfo | null = null;
	private lastResolvedCover: CoverInfo | null | undefined = undefined;
	private lastPlayMode: PlayMode | null = null;

	private hasRestoredInitialState = false;
	private ignoreNextZeroProgressEvent = false;

	private readonly dispatchTimelineThrottled: () => void;
	private readonly cancelTimelineThrottle: () => void;
	private readonly resetTimelineThrottle: () => void;

	private readonly audioDataListeners = new Set<AudioDataListener>();

	public constructor(driver: INcmDriver) {
		super();
		this.driver = driver;
		[
			this.dispatchTimelineThrottled,
			this.cancelTimelineThrottle,
			this.resetTimelineThrottle,
		] = throttle(() => this.dispatchTimelineUpdateNow(), 1000);
	}

	public async initialize(): Promise<void> {
		this.disposed = false;
		await this.driver.connect();

		if (this.disposed) {
			this.driver.disconnect();
			return;
		}

		this.eventAdapter = new NcmEventAdapter(this.driver.getEventCommander());
		this.registerNativeEvents();
		this.driver.subscribe(this.createDriverSignals());

		// 建立初始状态快照，保证后续同步读取与补发元数据流程具备完整上下文
		this.syncInitialState();
	}

	public dispose(): void {
		if (this.disposed) return;
		this.disposed = true;

		this.cancelTimelineThrottle();

		if (this.audioDataListeners.size > 0) {
			this.audioDataListeners.clear();
			this.driver.stopAudioData();
		}

		this.unregisterNativeEvents();
		this.eventAdapter?.dispose();
		this.eventAdapter = null;

		this.driver.disconnect();
		logger.debug("Disposed.", "NcmAdapter");
	}

	public getCurrentSongInfo(): SongInfo | null {
		try {
			return this.driver.getCurrentSongInfo();
		} catch (e) {
			if (e instanceof InconsistentStateError) {
				return null;
			}
			throw e;
		}
	}

	/**
	 * 获取当前歌曲，并将封面解析为可直接送达后端的形式（blob 优先）。
	 *
	 * 供会话中尚无当前曲目元数据时的补发场景使用，与 `songChange` 共用封面管线。
	 * 若取图期间发生切歌或封面变更则返回 `null`，由正常 `songChange` 流程接管。
	 */
	public async getResolvedCurrentSongInfo(): Promise<SongInfo | null> {
		const info = this.getCurrentSongInfo();
		if (!info) return null;

		try {
			const result = await this.coverManager.getCover(
				info,
				this.resolutionSetting,
			);
			const latestSong = this.currentSongInfo;
			if (
				this.disposed ||
				!latestSong ||
				!isSameSong(result.songInfo, latestSong) ||
				result.songInfo.cover?.url !== latestSong.cover?.url
			) {
				return null;
			}
			this.lastResolvedCover = result.cover;
			const resolvedSong =
				latestSong.duration && latestSong.duration > 0
					? latestSong
					: {
							...latestSong,
							duration: result.songInfo.duration ?? latestSong.duration,
						};
			return { ...resolvedSong, cover: result.cover };
		} catch (error) {
			if ((error as Error).name === "AbortError") return null;
			logger.error(
				`解析当前歌曲封面时错误: ${(error as Error).message}`,
				"NcmAdapter",
			);
			return null;
		}
	}

	public getPlaybackStatus(): PlaybackStatus {
		return this.playState;
	}

	public getTimelineInfo(): TimelineInfo | null {
		if (this.musicDuration > 0) {
			return {
				currentTime: this.musicPlayProgress,
				totalTime: this.musicDuration,
			};
		}
		return null;
	}

	public getPlayMode(): PlayMode {
		return this.driver.getPlayMode();
	}

	public getVolumeInfo(): VolumeInfo {
		return { volume: this.volume, isMuted: this.isMuted };
	}

	public hasNativeSmtcSupport(): boolean {
		return this.driver.hasNativeSmtcSupport();
	}

	public setInternalLogging(enabled: boolean): void {
		this.driver.setInternalLogging(enabled);
	}

	public setResolution(resolution: string): void {
		this.resolutionSetting = resolution;
	}

	public play(): void {
		this.driver.play();
	}

	public pause(): void {
		if (this.driver.optimisticPause) {
			this.updatePlayState("Paused");
		}
		this.driver.pause();
	}

	public stop(): void {
		this.pause();
		this.seekTo(0);
	}

	public nextSong(): void {
		this.driver.nextSong();
	}

	public previousSong(): void {
		this.driver.previousSong();
	}

	public seekTo(positionMs: number): void {
		const clampedPos = Math.max(0, positionMs);
		this.driver.seekTo(clampedPos, this.musicDuration);
	}

	public toggleShuffle(): void {
		const currentMode = this.getPlayMode();
		const nextMode = this.playModeController.getNextShuffleMode(currentMode);
		this.driver.applyPlayMode(nextMode);
	}

	public toggleRepeat(): void {
		const currentMode = this.getPlayMode();
		const nextMode = this.playModeController.getNextRepeatMode(currentMode);
		this.driver.applyPlayMode(nextMode);
	}

	public setRepeatMode(mode: RepeatMode): void {
		const currentMode = this.getPlayMode();
		const nextMode = this.playModeController.getRepeatMode(mode, currentMode);
		this.driver.applyPlayMode(nextMode);
	}

	public setVolume(level: number): void {
		const clampedLevel = Math.max(0, Math.min(1, level));
		this.driver.setVolume(clampedLevel);
	}

	public toggleMute(): void {
		this.driver.toggleMute(this.isMuted);
	}

	public override addEventListener<T extends keyof PlaybackEventMap & string>(
		type: T,
		listener: TypedEventListenerOrEventListenerObject<
			PlaybackEventMap,
			T
		> | null,
		options?: boolean | AddEventListenerOptions,
	): void {
		super.addEventListener(type, listener, options);

		// 主要是为了让其他插件使用者可以直接 addEventListener("audioDataUpdate", ...)
		// 或者 removeEventListener("audioDataUpdate", ...) 而不需要先调用其他方法
		// 或者用别的特殊通道来开启音频管线和监听音频数据
		if (type === "audioDataUpdate" && listener) {
			const targetListener = listener as AudioDataListener;
			if (!this.audioDataListeners.has(targetListener)) {
				this.audioDataListeners.add(targetListener);
				if (this.audioDataListeners.size === 1) {
					this.driver.startAudioData(this.onAudioDataReceived);
				}
			}
		}
	}

	public override removeEventListener<
		T extends keyof PlaybackEventMap & string,
	>(
		type: T,
		callback: TypedEventListenerOrEventListenerObject<
			PlaybackEventMap,
			T
		> | null,
		options?: EventListenerOptions | boolean,
	): void {
		super.removeEventListener(type, callback, options);

		if (type === "audioDataUpdate" && callback) {
			const targetCallback = callback as AudioDataListener;
			if (this.audioDataListeners.has(targetCallback)) {
				this.audioDataListeners.delete(targetCallback);
				if (this.audioDataListeners.size === 0) {
					this.driver.stopAudioData();
				}
			}
		}
	}

	private createDriverSignals(): DriverSignals {
		return {
			invalidateSong: () => this.syncSong(),
			invalidatePlayMode: () => this.syncPlayMode(),
			invalidatePlayState: () => {
				if (this.driver.playStateSource === "store") {
					this.syncPlayState();
				}
			},
			invalidateVolume: (patch) => this.syncVolume(patch),
		};
	}

	private syncInitialState(): void {
		const initialVolume = this.driver.getVolumeInfo();
		if (initialVolume) {
			this.volume = initialVolume.volume;
			this.isMuted = initialVolume.isMuted;
		}

		this.syncSong();
		this.syncPlayState();
		this.syncPlayMode();
	}

	private syncSong(): boolean {
		if (this.disposed) return true;

		let currentSongInfo: SongInfo | null;
		try {
			currentSongInfo = this.driver.getCurrentSongInfo();
		} catch (e) {
			if (e instanceof InconsistentStateError) {
				return false;
			}
			throw e;
		}

		const isNewSong = this.processSongInfoChange(currentSongInfo);

		if (
			isNewSong &&
			!this.hasRestoredInitialState &&
			this.currentTrackId &&
			this.driver.getSavedPlaybackPosition
		) {
			this.hasRestoredInitialState = true;
			void this.restoreInitialPlaybackPosition(this.currentTrackId);
		}

		return true;
	}

	private syncPlayMode(): void {
		if (this.disposed) return;

		const mode = this.driver.getPlayMode();
		if (
			!this.lastPlayMode ||
			this.lastPlayMode.isShuffling !== mode.isShuffling ||
			this.lastPlayMode.repeatMode !== mode.repeatMode
		) {
			this.lastPlayMode = mode;
			this.dispatch("playModeChange", mode);
		}
	}

	private syncPlayState(): void {
		if (this.disposed) return;
		this.updatePlayState(this.driver.getPlaybackStatus());
	}

	private syncVolume(patch?: Partial<VolumeInfo>): void {
		if (this.disposed) return;

		if (patch) {
			const nextVolume = patch.volume ?? this.volume;
			const nextMuted = patch.isMuted ?? this.isMuted;
			this.updateVolume(nextVolume, nextMuted);
			return;
		}

		const volumeInfo = this.driver.getVolumeInfo();
		if (volumeInfo) {
			this.updateVolume(volumeInfo.volume, volumeInfo.isMuted);
		}
	}

	private processSongInfoChange(currentSongInfo: SongInfo | null): boolean {
		if (!currentSongInfo) {
			return false;
		}

		const isNewSong = !isSameSong(currentSongInfo, this.currentSongInfo);

		const currentCoverUrl = currentSongInfo.cover?.url;
		const isCoverChanged = currentCoverUrl !== this.lastDispatchedCoverUrl;

		const rawDuration = currentSongInfo.duration;
		const duration =
			typeof rawDuration === "number" &&
			Number.isFinite(rawDuration) &&
			rawDuration > 0
				? rawDuration
				: 0;
		const durationReady = this.musicDuration === 0 && duration > 0;

		if (!isNewSong && !isCoverChanged && !durationReady) {
			if (duration > 0 && duration !== this.musicDuration) {
				this.musicDuration = duration;
			}
			return false;
		}

		this.currentSongInfo = currentSongInfo;
		this.currentTrackId =
			currentSongInfo.trackId ??
			(currentSongInfo.ncmId > 0 ? String(currentSongInfo.ncmId) : null);
		this.lastDispatchedSongId = currentSongInfo.ncmId;
		this.lastDispatchedCoverUrl = currentCoverUrl;

		if (isNewSong) {
			logger.info(
				`曲目切换: ${currentSongInfo.songName} (trackId: ${this.currentTrackId}, ncmId: ${currentSongInfo.ncmId}, duration: ${currentSongInfo.duration}ms)`,
				"NcmAdapter",
			);
			this.musicPlayProgress = 0;
			this.musicDuration = duration;
			this.dispatchTimelineUpdateNow();
		} else if (durationReady) {
			this.musicDuration = duration;
			this.dispatchTimelineUpdateNow();
		}

		if (!isNewSong && !isCoverChanged) {
			// 仅时长补齐时不中断在途封面下载，封面就绪后会读取最新的 currentSongInfo
			if (this.lastResolvedCover !== undefined) {
				this.dispatch("songChange", {
					...currentSongInfo,
					cover: this.lastResolvedCover,
				});
			}
			return false;
		}

		this.lastResolvedCover = undefined;
		this.coverManager
			.getCover(currentSongInfo, this.resolutionSetting)
			.then((result) => {
				if (this.disposed) return;
				const latestSong = this.currentSongInfo;
				if (
					latestSong &&
					isSameSong(result.songInfo, latestSong) &&
					result.songInfo.cover?.url === latestSong.cover?.url
				) {
					this.lastResolvedCover = result.cover;
					this.dispatch("songChange", {
						...latestSong,
						cover: result.cover,
					});
				}
			})
			.catch((error: Error) => {
				if (error.name === "AbortError") {
					return;
				}
				logger.error(`获取封面时错误: ${error.message}`, "NcmAdapter");
			});

		return isNewSong;
	}

	private async restoreInitialPlaybackPosition(trackId: string): Promise<void> {
		try {
			const positionMs = await this.driver.getSavedPlaybackPosition?.(trackId);
			if (
				this.disposed ||
				typeof positionMs !== "number" ||
				!Number.isFinite(positionMs) ||
				positionMs < 0
			) {
				return;
			}

			if (this.currentTrackId !== trackId) {
				return;
			}

			if (positionMs > 0) {
				this.ignoreNextZeroProgressEvent = true;
			}

			this.musicPlayProgress = positionMs;
			this.dispatchTimelineUpdateNow();
		} catch (e) {
			logger.warn("恢复上次播放进度失败:", "NcmAdapter", e);
		}
	}

	private registerNativeEvents(): void {
		if (!this.eventAdapter) return;

		if (this.driver.playStateSource === "nativeEvent") {
			this.eventAdapter.addEventListener(
				"playStateChange",
				this.onNativePlayStateChanged,
			);
		}
		this.eventAdapter.addEventListener("progressUpdate", this.onProgressUpdate);
		this.eventAdapter.addEventListener("seekUpdate", this.onSeekUpdate);
	}

	private unregisterNativeEvents(): void {
		if (!this.eventAdapter) return;

		try {
			if (this.driver.playStateSource === "nativeEvent") {
				this.eventAdapter.removeEventListener(
					"playStateChange",
					this.onNativePlayStateChanged,
				);
			}
			this.eventAdapter.removeEventListener(
				"progressUpdate",
				this.onProgressUpdate,
			);
			this.eventAdapter.removeEventListener("seekUpdate", this.onSeekUpdate);
		} catch (e) {
			logger.error("清理原生事件监听时发生错误:", "NcmAdapter", e);
		}
	}

	/**
	 * 判定一次原生进度事件是否属于当前曲目。
	 *
	 * `playId` 形如 `"${trackId}_${suffix}"`；切歌后旧音频管线仍可能短暂推送旧
	 * 曲目进度，归属不符时丢弃。尚未建立曲目标识时按放行处理。
	 */
	private isProgressForCurrentTrack(playId: string | undefined): boolean {
		if (!playId) return true;
		if (
			!this.currentTrackId &&
			(this.lastDispatchedSongId === null || this.lastDispatchedSongId === 0)
		) {
			return true;
		}

		const separatorIndex = playId.search(/[_|]/);
		const eventTrackId =
			separatorIndex !== -1 ? playId.slice(0, separatorIndex) : playId;

		if (this.currentTrackId) {
			const currentTrackLower = this.currentTrackId.toLowerCase();
			if (
				eventTrackId.toLowerCase() === currentTrackLower ||
				playId.toLowerCase().startsWith(`${currentTrackLower}_`)
			) {
				return true;
			}
		}

		if (this.lastDispatchedSongId !== null && this.lastDispatchedSongId !== 0) {
			const currentSongIdStr = String(this.lastDispatchedSongId);
			if (
				eventTrackId === currentSongIdStr ||
				playId.startsWith(`${currentSongIdStr}_`)
			) {
				return true;
			}
		}

		logger.debug(
			`丢弃不属于当前曲目的进度事件: playId=${playId}, eventTrackId=${eventTrackId}, currentTrackId=${this.currentTrackId}, ncmId=${this.lastDispatchedSongId}`,
			"NcmAdapter",
		);
		return false;
	}

	private updatePlayState(newState: PlaybackStatus): void {
		if (this.playState !== newState) {
			this.playState = newState;
			this.dispatch("playStateChange", this.playState);
		}
	}

	private updateTimeline(currentTime: number, totalTime?: number): void {
		this.musicPlayProgress = currentTime;
		if (totalTime !== undefined && totalTime > 0) {
			this.musicDuration = totalTime;
		}

		this.dispatch("rawTimelineUpdate", {
			currentTime: this.musicPlayProgress,
			totalTime: this.musicDuration,
		});

		this.dispatchTimelineThrottled();
	}

	private dispatchTimelineUpdateNow(): void {
		this.dispatch("timelineUpdate", {
			currentTime: this.musicPlayProgress,
			totalTime: this.musicDuration,
		});
	}

	private updateVolume(volume: number, isMuted: boolean): void {
		if (this.volume !== volume || this.isMuted !== isMuted) {
			this.volume = volume;
			this.isMuted = isMuted;

			this.dispatch("volumeChange", {
				volume: this.volume,
				isMuted: this.isMuted,
			});
		}
	}

	private readonly onProgressUpdate = (
		e: ParsedEventMap["progressUpdate"],
	): void => {
		if (!this.isProgressForCurrentTrack(e.detail.playId)) return;

		if (this.ignoreNextZeroProgressEvent && e.detail.currentMs === 0) {
			this.ignoreNextZeroProgressEvent = false;
			return;
		}

		if (e.detail.currentMs > 0) {
			this.ignoreNextZeroProgressEvent = false;
		}

		this.updateTimeline(e.detail.currentMs);
	};

	private readonly onSeekUpdate = (e: ParsedEventMap["seekUpdate"]): void => {
		if (!this.isProgressForCurrentTrack(e.detail.playId)) return;
		this.musicPlayProgress = e.detail.currentMs;
		this.resetTimelineThrottle();
	};

	private readonly onNativePlayStateChanged = (
		e: ParsedEventMap["playStateChange"],
	): void => {
		this.updatePlayState(e.detail);
	};

	private readonly onAudioDataReceived = (
		data: AudioDataInfo | AudioDataInfo[],
	): void => {
		if (this.disposed) return;

		const payload = Array.isArray(data) ? data[0] : data;
		if (payload && payload.data instanceof ArrayBuffer) {
			this.dispatch("audioDataUpdate", payload);
		}
	};
}
