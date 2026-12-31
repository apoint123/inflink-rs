import type { DriverSignals, INcmDriver } from "@/adapters/driver";
import type {
	AudioDataInfo,
	PlaybackStatus,
	PlayMode,
	SongInfo,
	VolumeInfo,
} from "@/types/api";
import {
	DomElementNotFoundError,
	ReduxStoreNotFoundError,
} from "@/types/errors";
import type { OrpheusCommand } from "@/types/global";
import type { v2 } from "@/types/ncm";
import {
	findModule,
	getWebpackRequire,
	type WebpackRequire,
	waitForElement,
} from "@/utils";
import logger from "@/utils/logger";

const Controller = typeof ctl !== "undefined" ? ctl : null;
const DataController = typeof dc !== "undefined" ? dc : null;

const V2_REDUX_PLAY_STATE = {
	END: -1,
	STOP: 0,
	PAUSE: 1,
	PLAYING: 2,
} as const;

const V2_PLAY_MODES = {
	LIST_LOOP: "playorder",
	SINGLE_LOOP: "playcycle",
	RANDOM: "playrandom",
	ORDER: "playonce",
	AI: "playai",
} as const;

type NcmV2PlayMode = (typeof V2_PLAY_MODES)[keyof typeof V2_PLAY_MODES];

function isValidNcmPlayMode(
	mode: string | undefined,
): mode is NcmV2PlayMode | undefined {
	if (mode === undefined) {
		return true;
	}
	return (Object.values(V2_PLAY_MODES) as string[]).includes(mode);
}

function toCanonicalPlayMode(ncmMode: NcmV2PlayMode): PlayMode {
	switch (ncmMode) {
		case V2_PLAY_MODES.RANDOM:
			return { isShuffling: true, repeatMode: "List" };
		case V2_PLAY_MODES.LIST_LOOP:
			return { isShuffling: false, repeatMode: "List" };
		case V2_PLAY_MODES.SINGLE_LOOP:
			return { isShuffling: false, repeatMode: "Track" };
		case V2_PLAY_MODES.ORDER:
			return { isShuffling: false, repeatMode: "None" };
		case V2_PLAY_MODES.AI:
			return { isShuffling: false, repeatMode: "AI" };
		default:
			return { isShuffling: false, repeatMode: "None" };
	}
}

function fromCanonicalPlayMode(playMode: PlayMode): NcmV2PlayMode {
	if (playMode.isShuffling) {
		return V2_PLAY_MODES.RANDOM;
	}
	switch (playMode.repeatMode) {
		case "List":
			return V2_PLAY_MODES.LIST_LOOP;
		case "Track":
			return V2_PLAY_MODES.SINGLE_LOOP;
		case "AI":
			return V2_PLAY_MODES.AI;
		default:
			return V2_PLAY_MODES.ORDER;
	}
}

/**
 * 封装对 v2 活动播放器实例（如 defPlayer、fmPlayer）的混淆 API 调用。
 */
class NcmV2PlayerApi {
	private readonly playerInstance: v2.PlayerInstance;

	public constructor(playerInstance: v2.PlayerInstance) {
		this.playerInstance = playerInstance;
	}

	public resume(): void {
		this.playerInstance.KJ("play");
	}

	public pause(): void {
		this.playerInstance.KJ("pause");
	}

	public next(): void {
		this.playerInstance.KJ("playnext");
	}

	public previous(): void {
		this.playerInstance.KJ("playprev");
	}

	public seek(progressRatio: number): void {
		this.playerInstance.Qn(progressRatio);
	}

	public switchMode(mode: NcmV2PlayMode): void {
		this.playerInstance.KJ(`mode_${mode}`);
	}

	public getCurrentTrackObject(): v2.PlayerTrack | null {
		return this.playerInstance.MF?.U() ?? null;
	}
}

class NcmV2ApiClient {
	public getActivePlayerInstance(): v2.PlayerInstance | null {
		return Controller?.player?.Hn() ?? null;
	}

	public getProgramFromCache(
		id: number | string,
	): v2.ProgramCacheData | null | undefined {
		return DataController?.program.$(id);
	}

	public getVolume(): number {
		return Controller?.cefPlayer?.K6() ?? 1.0;
	}

	public isMuted(): boolean {
		return Controller?.cefPlayer?.a6 ?? false;
	}

	public setVolume(level: number): void {
		Controller?.cefPlayer?.F6(level);
	}

	public setMuted(mute: boolean): void {
		Controller?.cefPlayer?.T6(mute);
	}

	public addVolumeListener(
		callback: v2.CefPlayerEventMap["onvolumechange"],
	): void {
		Controller?.cefPlayer?.Ti("onvolumechange", callback);
	}

	public removeVolumeListener(
		callback: v2.CefPlayerEventMap["onvolumechange"],
	): void {
		Controller?.cefPlayer?.Ii("onvolumechange", callback);
	}

	public addMuteListener(callback: v2.CefPlayerEventMap["onmutechange"]): void {
		Controller?.cefPlayer?.Ti("onmutechange", callback);
	}

	public removeMuteListener(
		callback: v2.CefPlayerEventMap["onmutechange"],
	): void {
		Controller?.cefPlayer?.Ii("onmutechange", callback);
	}
}

interface FiberNode {
	memoizedProps?: {
		store?: v2.NCMStore;
	};
	return: FiberNode | null;
}

/**
 * 通过 React Fiber 树查找网易云 v2 的 Redux Store 实例。
 */
async function findReduxStore(selector: string): Promise<v2.NCMStore> {
	const rootEl = await waitForElement(selector);
	if (!rootEl) {
		throw new DomElementNotFoundError(selector);
	}

	const findStoreInFiberTree = (node: FiberNode | null): v2.NCMStore | null => {
		let currentNode = node;
		while (currentNode) {
			if (currentNode.memoizedProps?.store) {
				return currentNode.memoizedProps.store;
			}
			currentNode = currentNode.return;
		}
		return null;
	};

	const appEl = rootEl.firstElementChild as HTMLElement;
	if (!appEl) {
		throw new ReduxStoreNotFoundError("根元素没有子元素");
	}

	const fiberKey = Object.keys(appEl).find(
		(key) =>
			key.startsWith("__reactFiber$") ||
			key.startsWith("__reactInternalInstance$"),
	);
	if (!fiberKey) {
		throw new ReduxStoreNotFoundError("找不到 Fiber key");
	}

	const startNode = (appEl as unknown as Record<string, FiberNode>)[fiberKey];
	if (!startNode) {
		throw new ReduxStoreNotFoundError("找不到起始 Fiber 节点");
	}

	const store = findStoreInFiberTree(startNode);
	if (!store) {
		throw new ReduxStoreNotFoundError("找不到 redux store");
	}
	return store;
}

/**
 * 网易云音乐 V2 客户端驱动。
 * 负责连接 V2 的 Redux Store、混淆播放器实例与 `cefPlayer` 事件，
 * 向 `NcmAdapter` 提供只读状态提取、变更通知和原子控制命令。
 */
export class V2NcmDriver implements INcmDriver {
	public readonly playStateSource = "store" as const;

	private reduxStore: v2.NCMStore | null = null;
	private unsubscribeStore: (() => void) | null = null;
	private signals: DriverSignals | null = null;
	private readonly apiClient = new NcmV2ApiClient();

	private ncmWantsAudioData = false;
	private pluginWantsAudioData = false;
	private originalSetAudioDataEnabled?: (enabled: boolean) => void;
	private pcmSubscription: { unsubscribe: () => void } | null = null;
	private v2AudioPlayerPcmData$:
		| v2.V2AudioPlayerModule["a"]["audioplayer"]["audioPlayerPcmData$"]
		| null = null;

	private get activePlayerApi(): NcmV2PlayerApi | null {
		const currentPlayerInstance = this.apiClient.getActivePlayerInstance();
		return currentPlayerInstance
			? new NcmV2PlayerApi(currentPlayerInstance)
			: null;
	}

	public async connect(): Promise<void> {
		this.reduxStore = await findReduxStore("#portal_root");

		const require = await getWebpackRequire();
		this.initializeV2AudioData(require);

		if (import.meta.env.DEV) {
			window.infstore = this.reduxStore;
		}
	}

	public subscribe(signals: DriverSignals): void {
		this.signals = signals;

		if (this.reduxStore) {
			let lastPlayMode: string | undefined;
			let lastPlayState: number | undefined;

			this.unsubscribeStore = this.reduxStore.subscribe(() => {
				const playingState = this.reduxStore?.getState()?.playing;
				if (!playingState) return;

				signals.invalidateSong();

				if (playingState.playMode !== lastPlayMode) {
					lastPlayMode = playingState.playMode;
					signals.invalidatePlayMode();
				}

				if (playingState.playingState !== lastPlayState) {
					lastPlayState = playingState.playingState;
					signals.invalidatePlayState();
				}
			});
		}

		try {
			this.apiClient.addVolumeListener(this.onVolumeChanged);
			this.apiClient.addMuteListener(this.onMuteChanged);
		} catch (e) {
			logger.error("注册音量事件监听失败:", "Driver V2", e);
		}
	}

	public disconnect(): void {
		if (this.unsubscribeStore) {
			this.unsubscribeStore();
			this.unsubscribeStore = null;
		}

		try {
			this.apiClient.removeVolumeListener(this.onVolumeChanged);
			this.apiClient.removeMuteListener(this.onMuteChanged);
		} catch (e) {
			logger.error("清理原生事件监听时发生错误:", "Driver V2", e);
		}

		this.stopAudioData();
		this.signals = null;
		logger.debug("Disconnected.", "Driver V2");
	}

	public getEventCommander(): OrpheusCommand | undefined {
		return undefined;
	}

	public hasNativeSmtcSupport(): boolean {
		return false;
	}

	public setInternalLogging(enabled: boolean): void {
		if (import.meta.env.DEV) {
			if (window.APP_CONF) {
				window.APP_CONF.console = enabled;
				logger.info(`内部日志已${enabled ? "开启" : "关闭"}`, "Driver V2");
			} else {
				logger.warn(
					"未找到 window.APP_CONF, 无法把内部日志打印到控制台上",
					"Driver V2",
				);
			}
		}
	}

	public getCurrentSongInfo(): SongInfo | null {
		const trackObject = this.activePlayerApi?.getCurrentTrackObject() ?? null;
		const songData = trackObject?.data;

		if (!songData) {
			return null;
		}

		const duration =
			typeof songData.duration === "number" && songData.duration > 0
				? songData.duration
				: undefined;

		if (typeof songData.id === "string") {
			const lrcid = trackObject?.from?.lrcid;
			const ncmId = typeof lrcid === "number" && lrcid > 0 ? lrcid : 0;

			return {
				songName: songData.name || "未知歌曲",
				authorName:
					songData.artists?.map((v) => v.name).join(" / ") || "未知作者",
				albumName: songData.album?.name || "未知专辑",
				cover: songData.album?.picUrl ? { url: songData.album.picUrl } : null,
				ncmId,
				duration,
				trackId: String(songData.id || trackObject?.uiOpts?.playId || ncmId),
			};
		}

		if (typeof songData.programId === "number") {
			const programCache = this.apiClient.getProgramFromCache(
				songData.programId,
			);

			if (programCache) {
				return {
					songName: programCache.name || "未知播客",
					authorName: programCache.dj?.nickname || "未知主播",
					albumName: programCache.radio?.name || "未知播单",
					cover: programCache.coverUrl ? { url: programCache.coverUrl } : null,
					ncmId: programCache.id,
					duration,
					trackId: String(programCache.id || songData.programId),
				};
			}

			const radioPic = songData.radio?.picUrl ?? songData.album?.picUrl;
			return {
				songName: songData.name || "未知播客",
				authorName:
					songData.artists?.map((v) => v.name).join(" / ") || "未知主播",
				albumName: songData.radio?.name || "未知播单",
				cover: radioPic ? { url: radioPic } : null,
				ncmId: songData.programId,
				duration,
				trackId: String(songData.programId || songData.id),
			};
		}

		return {
			songName: songData.name || "未知歌名",
			authorName:
				songData.artists?.map((v) => v.name).join(" / ") || "未知艺术家",
			albumName: songData.album?.name || "未知专辑",
			cover: songData.album?.picUrl ? { url: songData.album.picUrl } : null,
			ncmId: songData.id,
			duration,
			trackId: String(songData.id),
		};
	}

	public getPlayMode(): PlayMode {
		const currentNcmMode = this.reduxStore?.getState().playing?.playMode;
		if (isValidNcmPlayMode(currentNcmMode) && currentNcmMode) {
			return toCanonicalPlayMode(currentNcmMode);
		}
		return { isShuffling: false, repeatMode: "None" };
	}

	public getPlaybackStatus(): PlaybackStatus {
		const state = this.reduxStore?.getState()?.playing?.playingState;
		return state === V2_REDUX_PLAY_STATE.PLAYING ? "Playing" : "Paused";
	}

	public getVolumeInfo(): VolumeInfo | null {
		try {
			return {
				volume: this.apiClient.getVolume(),
				isMuted: this.apiClient.isMuted(),
			};
		} catch (e) {
			logger.warn("获取音量状态失败:", "Driver V2", e);
			return null;
		}
	}

	public startAudioData(
		onData: (data: AudioDataInfo | AudioDataInfo[]) => void,
	): void {
		this.pluginWantsAudioData = true;
		this.syncAudioDataState();

		if (this.v2AudioPlayerPcmData$ && !this.pcmSubscription) {
			this.pcmSubscription = this.v2AudioPlayerPcmData$.subscribe(onData);
		}
	}

	public stopAudioData(): void {
		if (!this.pluginWantsAudioData && !this.pcmSubscription) {
			return;
		}

		this.pluginWantsAudioData = false;
		this.syncAudioDataState();

		if (this.pcmSubscription) {
			this.pcmSubscription.unsubscribe();
			this.pcmSubscription = null;
		}
	}

	public play(): void {
		this.activePlayerApi?.resume();
	}

	public pause(): void {
		this.activePlayerApi?.pause();
	}

	public nextSong(): void {
		this.activePlayerApi?.next();
	}

	public previousSong(): void {
		this.activePlayerApi?.previous();
	}

	public seekTo(positionMs: number, durationMs: number): void {
		if (durationMs > 0) {
			this.activePlayerApi?.seek(positionMs / durationMs);
		}
	}

	public applyPlayMode(mode: PlayMode): void {
		this.activePlayerApi?.switchMode(fromCanonicalPlayMode(mode));
	}

	public setVolume(clampedLevel: number): void {
		this.apiClient.setVolume(clampedLevel);
	}

	public toggleMute(currentMuted: boolean): void {
		this.apiClient.setMuted(!currentMuted);
	}

	private initializeV2AudioData(require: WebpackRequire): void {
		const audioMod = findModule<v2.V2AudioPlayerModule>(
			require,
			(exports: unknown): exports is v2.V2AudioPlayerModule => {
				if (!exports || typeof exports !== "object") {
					return false;
				}

				return (
					typeof (exports as v2.V2AudioPlayerModule).a?.audioplayer
						?.setAudioDataTransferEnableStatus === "function"
				);
			},
		);

		if (!audioMod?.a?.audioplayer) {
			logger.warn(
				"未找到 V2 audioplayer 模块，音频数据功能不可用",
				"Driver V2",
			);
			return;
		}

		const parentObj = audioMod.a;
		const originalAudioPlayer = parentObj.audioplayer;

		this.originalSetAudioDataEnabled =
			originalAudioPlayer.setAudioDataTransferEnableStatus.bind(
				originalAudioPlayer,
			);
		this.v2AudioPlayerPcmData$ = originalAudioPlayer.audioPlayerPcmData$;

		const proxy = new Proxy(originalAudioPlayer, {
			get: (target, prop, receiver) => {
				if (prop === "setAudioDataTransferEnableStatus") {
					return (enabled: boolean) => {
						this.ncmWantsAudioData = enabled;
						this.syncAudioDataState();
					};
				}
				return Reflect.get(target, prop, receiver);
			},
		});

		try {
			parentObj.audioplayer = proxy;
		} catch (e) {
			logger.error("挂载 V2 Proxy 失败", "Driver V2", e);
		}
	}

	private syncAudioDataState(): void {
		const shouldEnable = this.ncmWantsAudioData || this.pluginWantsAudioData;
		this.originalSetAudioDataEnabled?.(shouldEnable);
	}

	private readonly onVolumeChanged = (
		payload: v2.CefPlayerVolumePayload,
	): void => {
		this.signals?.invalidateVolume({ volume: payload.volume });
	};

	private readonly onMuteChanged = (payload: v2.CefPlayerMutePayload): void => {
		this.signals?.invalidateVolume({ isMuted: payload.mute });
	};
}
