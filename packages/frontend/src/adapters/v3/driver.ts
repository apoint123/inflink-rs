/** biome-ignore-all lint/complexity/useLiteralKeys: 和 ts 配置 noPropertyAccessFromIndexSignature 冲突 */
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
	InconsistentStateError,
	ReduxStoreNotFoundError,
} from "@/types/errors";
import type { OrpheusCommand } from "@/types/global";
import type { v3 } from "@/types/ncm";
import {
	findModule,
	getWebpackRequire,
	type WebpackRequire,
	waitForElement,
} from "@/utils";
import logger from "@/utils/logger";
import { type AudioPlayer, AudioPlayerWrapper } from "./audioPlayerWrapper";
import { patchInternalLogger } from "./patchInternalLogger";

const V3_PLAY_MODES = {
	SHUFFLE: "playRandom",
	LOOP: "playCycle",
	ONE_LOOP: "playOneCycle",
	ORDER: "playOrder",
	AI: "playAi",
	// 直接切换到 FM 播放模式会让网易云进入不一致状态，不对外映射
	FM: "playFm",
} as const;

type NcmV3PlayMode = (typeof V3_PLAY_MODES)[keyof typeof V3_PLAY_MODES];

function toCanonicalPlayMode(ncmMode: NcmV3PlayMode): PlayMode {
	switch (ncmMode) {
		case V3_PLAY_MODES.SHUFFLE:
			return { isShuffling: true, repeatMode: "List" };
		case V3_PLAY_MODES.LOOP:
			return { isShuffling: false, repeatMode: "List" };
		case V3_PLAY_MODES.ONE_LOOP:
			return { isShuffling: false, repeatMode: "Track" };
		case V3_PLAY_MODES.ORDER:
			return { isShuffling: false, repeatMode: "None" };
		case V3_PLAY_MODES.AI:
			return { isShuffling: false, repeatMode: "AI" };
		default:
			return { isShuffling: false, repeatMode: "None" };
	}
}

function fromCanonicalPlayMode(playMode: PlayMode): NcmV3PlayMode {
	if (playMode.isShuffling) {
		return V3_PLAY_MODES.SHUFFLE;
	}
	switch (playMode.repeatMode) {
		case "List":
			return V3_PLAY_MODES.LOOP;
		case "Track":
			return V3_PLAY_MODES.ONE_LOOP;
		case "AI":
			return V3_PLAY_MODES.AI;
		default:
			return V3_PLAY_MODES.ORDER;
	}
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const SELECTORS = {
	REACT_ROOT: "#root",
};

interface FiberNode {
	memoizedProps?: {
		store?: v3.NCMStore;
		value?: {
			store?: v3.NCMStore;
		};
	};
	child?: FiberNode | null;
	sibling?: FiberNode | null;
	return?: FiberNode | null;
}

function extractStore(node: FiberNode | null | undefined): v3.NCMStore | null {
	const candidate =
		node?.memoizedProps?.store ?? node?.memoizedProps?.value?.store;
	if (
		candidate &&
		typeof candidate.getState === "function" &&
		typeof candidate.subscribe === "function"
	) {
		return candidate;
	}
	return null;
}

function findStoreInRootFiber(rootEl: v3.ReactRootElement): v3.NCMStore | null {
	// React 16 attaches __reactContainere$<id> on #root; BFS handles depth shifts and context Providers.
	const rootKey = Object.keys(rootEl).find(
		(key) =>
			key.startsWith("__reactContainere$") ||
			key.startsWith("__reactContainer$") ||
			key.startsWith("__reactFiber$") ||
			key.startsWith("__reactInternalInstance$"),
	);
	const rawEntry = rootKey
		? (
				rootEl as unknown as Record<
					string,
					({ current?: FiberNode } & FiberNode) | undefined
				>
			)[rootKey]
		: undefined;
	const start =
		rootEl._reactRootContainer?._internalRoot?.current ??
		rawEntry?.current ??
		rawEntry;

	if (start) {
		const queue: FiberNode[] = [start];
		const visited = new Set<FiberNode>();
		while (queue.length > 0 && visited.size < 64) {
			const node = queue.shift();
			if (!node || visited.has(node)) continue;
			visited.add(node);

			const store = extractStore(node);
			if (store) return store;

			if (node.child) queue.push(node.child);
			if (node.sibling) queue.push(node.sibling);
		}
	}

	const appEl = rootEl.firstElementChild;
	if (!appEl) return null;

	const fiberKey = Object.keys(appEl).find(
		(key) =>
			key.startsWith("__reactFiber$") ||
			key.startsWith("__reactInternalInstance$"),
	);
	if (!fiberKey) return null;

	let cur: FiberNode | null | undefined = (
		appEl as unknown as Record<string, FiberNode>
	)[fiberKey];
	while (cur) {
		const store = extractStore(cur);
		if (store) return store;
		cur = cur.return;
	}
	return null;
}

async function waitForReduxStore(
	findFromDva: () => v3.NCMStore | null,
	timeoutMs = 30000,
): Promise<v3.NCMStore> {
	const immediate = findFromDva();
	if (immediate) {
		logger.debug("通过 dva-tool 获取到 Redux Store", "Driver V3");
		return immediate;
	}

	const rootEl = (await waitForElement(
		SELECTORS.REACT_ROOT,
	)) as v3.ReactRootElement;
	if (!rootEl) {
		throw new DomElementNotFoundError(
			`找不到 React 根元素 (${SELECTORS.REACT_ROOT})`,
		);
	}

	const interval = 100;
	let elapsedTime = 0;

	while (elapsedTime < timeoutMs) {
		try {
			const dvaStore = findFromDva();
			if (dvaStore) {
				logger.debug("通过 dva-tool 获取到 Redux Store", "Driver V3");
				return dvaStore;
			}

			const fiberStore = findStoreInRootFiber(rootEl);
			if (fiberStore) {
				logger.debug("通过 Fiber Tree 获取到 Redux Store", "Driver V3");
				return fiberStore;
			}
		} catch (e) {
			logger.info("Polling for Redux store failed once:", "Driver V3", e);
		}

		await delay(interval);
		elapsedTime += interval;
	}

	throw new ReduxStoreNotFoundError(`在 ${timeoutMs}ms 后仍未找到 Redux Store`);
}

/**
 * 网易云音乐 V3 客户端驱动。
 * 负责发现 V3 的 Redux Store、内部 `Bridge`、`AudioPlayer` 与持久化存储模块，
 * 向 `NcmAdapter` 提供只读状态提取、细粒度失效通知和原子控制命令。
 */
export class V3NcmDriver implements INcmDriver {
	public readonly playStateSource = "nativeEvent" as const;

	/**
	 * 网易云 v3 版本在暂停时会进行几百毫秒的淡出，之后才会上报暂停，
	 * 需要乐观更新以立刻反映已暂停
	 */
	public readonly optimisticPause = true as const;

	private reduxStore: v3.NCMStore | null = null;
	private unsubscribeStore: (() => void) | null = null;
	private bridgeCommander: OrpheusCommand | undefined;
	private storageModule: v3.NcmStorageModule | null = null;
	private audioPlayerWrapper: AudioPlayerWrapper | null = null;
	private isInternalLoggingEnabled = false;

	public async connect(): Promise<void> {
		const require = await getWebpackRequire();

		if (import.meta.env.DEV) {
			patchInternalLogger(require, () => this.isInternalLoggingEnabled);
		}

		// 先等待 Store 就绪，确保 app.chunk 中的核心模块均已初始化完毕
		this.reduxStore = await waitForReduxStore(() =>
			this.findReduxStoreFromDva(require),
		);

		this.initializeAudioPlayer(require);
		this.bridgeCommander = this.findBridgeCommander(require);
		this.initializeStorage(require);

		if (import.meta.env.DEV) {
			window.infstore = this.reduxStore;
		}
	}

	public subscribe(signals: DriverSignals): void {
		if (!this.reduxStore) return;

		let lastTrackId: string | undefined;
		let lastResourceType: v3.PlayingInfo["resourceType"];
		let lastOnlineResourceId: string | undefined;
		let lastTrackFileType: v3.PlayingInfo["trackFileType"];
		let lastDuration: number | undefined;
		let lastCoverUrl: string | undefined;
		let lastVoiceId: string | undefined;
		let lastVoiceDuration: number | undefined;
		let lastVoiceCoverUrl: string | undefined;
		let lastPlayMode: v3.PlayMode | undefined;
		let lastVolume: number | undefined;

		this.unsubscribeStore = this.reduxStore.subscribe(() => {
			const state = this.reduxStore?.getState();
			const playingInfo = state?.playing;
			if (!playingInfo) return;

			const currentVoice = state["page:vinylPage"]?.currentVoice;
			const trackId = playingInfo.resourceTrackId;
			const resourceType = playingInfo.resourceType;
			const onlineResourceId = playingInfo.onlineResourceId;
			const trackFileType = playingInfo.trackFileType;
			const duration = playingInfo.curTrack?.duration;
			const coverUrl = playingInfo.resourceCoverUrl;
			const voiceId = currentVoice?.id;
			const voiceDuration = currentVoice?.duration;
			const voiceCoverUrl = currentVoice?.coverUrl;

			if (
				trackId !== lastTrackId ||
				resourceType !== lastResourceType ||
				onlineResourceId !== lastOnlineResourceId ||
				trackFileType !== lastTrackFileType ||
				duration !== lastDuration ||
				coverUrl !== lastCoverUrl ||
				voiceId !== lastVoiceId ||
				voiceDuration !== lastVoiceDuration ||
				voiceCoverUrl !== lastVoiceCoverUrl
			) {
				if (signals.invalidateSong()) {
					lastTrackId = trackId;
					lastResourceType = resourceType;
					lastOnlineResourceId = onlineResourceId;
					lastTrackFileType = trackFileType;
					lastDuration = duration;
					lastCoverUrl = coverUrl;
					lastVoiceId = voiceId;
					lastVoiceDuration = voiceDuration;
					lastVoiceCoverUrl = voiceCoverUrl;
				}
			}

			if (playingInfo.playingMode !== lastPlayMode) {
				lastPlayMode = playingInfo.playingMode;
				signals.invalidatePlayMode();
			}

			if (playingInfo.playingVolume !== lastVolume) {
				lastVolume = playingInfo.playingVolume;
				signals.invalidateVolume();
			}
		});
	}

	public disconnect(): void {
		if (this.unsubscribeStore) {
			this.unsubscribeStore();
			this.unsubscribeStore = null;
		}
		this.audioPlayerWrapper?.dispose();
		logger.debug("Disconnected.", "Driver V3");
	}

	public getEventCommander(): OrpheusCommand | undefined {
		return this.bridgeCommander;
	}

	public hasNativeSmtcSupport(): boolean {
		return this.audioPlayerWrapper?.hasSmtcSupport() ?? false;
	}

	public setInternalLogging(enabled: boolean): void {
		if (import.meta.env.DEV) {
			this.isInternalLoggingEnabled = enabled;
		}
	}

	public getCurrentSongInfo(): SongInfo | null {
		const state = this.reduxStore?.getState();
		const playingInfo = state?.playing;

		if (playingInfo?.resourceType === "voice") {
			const currentVoice = state?.["page:vinylPage"]?.currentVoice;

			if (
				!currentVoice ||
				String(currentVoice.id) !== String(playingInfo.onlineResourceId)
			) {
				throw new InconsistentStateError(
					"播客信息尚未同步 (page:vinylPage 与 playing state 不一致)",
				);
			}

			const voiceId = parseInt(currentVoice.id, 10);
			if (Number.isNaN(voiceId) || voiceId === 0) {
				return null;
			}

			const duration =
				typeof currentVoice.duration === "number" ? currentVoice.duration : 0;

			return {
				songName: currentVoice.name || "未知播客",
				authorName:
					currentVoice.track?.artists?.map((v) => v.name).join(" / ") ||
					"未知主播",
				albumName: currentVoice.radio?.name || "未知播单",
				cover: currentVoice.coverUrl ? { url: currentVoice.coverUrl } : null,
				ncmId: voiceId,
				duration: duration > 0 ? duration : undefined,
				trackId: String(playingInfo.resourceTrackId || currentVoice.id),
			};
		}

		if (!playingInfo?.resourceTrackId) {
			return null;
		}

		const albumName =
			playingInfo.curTrack?.album?.albumName ??
			playingInfo.curTrack?.album?.name ??
			playingInfo.resourceName ??
			"未知专辑";

		const trackIdSource =
			(playingInfo.trackFileType === "local" && playingInfo.onlineResourceId) ||
			playingInfo.resourceTrackId;

		if (!trackIdSource) {
			return null;
		}

		const trackIdStr = String(trackIdSource);
		const currentTrackId =
			/^\d+$/.test(trackIdStr) && trackIdStr !== "0"
				? parseInt(trackIdStr, 10)
				: 0;

		if (Number.isNaN(currentTrackId)) {
			return null;
		}

		const coverUrl = playingInfo.resourceCoverUrl || "";
		const duration = playingInfo.curTrack?.duration ?? 0;

		return {
			songName: playingInfo.resourceName || "未知歌名",
			authorName:
				playingInfo.resourceArtists?.map((v) => v.name).join(" / ") ||
				"未知艺术家",
			albumName,
			cover: coverUrl ? { url: coverUrl } : null,
			ncmId: currentTrackId,
			duration: duration > 0 ? duration : undefined,
			trackId: String(playingInfo.resourceTrackId),
		};
	}

	public getPlayMode(): PlayMode {
		const newNcmMode = this.reduxStore?.getState().playing?.playingMode;
		if (newNcmMode) {
			return toCanonicalPlayMode(newNcmMode);
		}
		return { isShuffling: false, repeatMode: "None" };
	}

	public getPlaybackStatus(): PlaybackStatus {
		return this.reduxStore?.getState().playing?.playingState === 2
			? "Playing"
			: "Paused";
	}

	public getVolumeInfo(): VolumeInfo | null {
		const volume = this.reduxStore?.getState().playing?.playingVolume;
		if (typeof volume !== "number") {
			return null;
		}
		return { volume, isMuted: volume === 0 };
	}

	public async getSavedPlaybackPosition(
		trackId: string,
	): Promise<number | null> {
		if (!this.storageModule) {
			return null;
		}

		const lastPlayingInfo = await this.storageModule.lastPlaying.get();
		if (
			!lastPlayingInfo?.trackId ||
			typeof lastPlayingInfo.current !== "number"
		) {
			return null;
		}

		if (String(lastPlayingInfo.trackId) !== String(trackId)) {
			return null;
		}

		return lastPlayingInfo.current * 1000;
	}

	public startAudioData(
		onData: (data: AudioDataInfo | AudioDataInfo[]) => void,
	): void {
		this.audioPlayerWrapper?.setPluginAudioDataCallback((data) => onData(data));
	}

	public stopAudioData(): void {
		this.audioPlayerWrapper?.setPluginAudioDataCallback(undefined);
	}

	public play(): void {
		this.reduxStore?.dispatch({
			type: "playing/resume",
			payload: { triggerScene: "desktopLyric" },
		});
	}

	public pause(): void {
		this.reduxStore?.dispatch({
			type: "playing/pause",
			payload: { triggerScene: "desktopLyric" },
		});
	}

	public nextSong(): void {
		this.reduxStore?.dispatch({
			type: "playingList/jump2Track",
			payload: { flag: 1, type: "call", triggerScene: "hotKey" },
		});
	}

	public previousSong(): void {
		this.reduxStore?.dispatch({
			type: "playingList/jump2Track",
			payload: { flag: -1, type: "call", triggerScene: "hotKey" },
		});
	}

	public seekTo(positionMs: number): void {
		this.reduxStore?.dispatch({
			type: "playing/setPlayingPosition",
			// payload 中的 duration 字段实际表示跳转目标位置（秒）
			payload: { duration: positionMs / 1000 },
		});
	}

	public applyPlayMode(mode: PlayMode): void {
		if (!this.reduxStore) return;
		this.reduxStore.dispatch({
			type: "playing/switchPlayingMode",
			payload: {
				playingMode: fromCanonicalPlayMode(mode),
				triggerScene: "sysTray",
			},
		});
	}

	public setVolume(clampedLevel: number): void {
		this.reduxStore?.dispatch({
			type: "playing/setVolume",
			payload: { volume: clampedLevel },
		});
	}

	public toggleMute(): void {
		this.reduxStore?.dispatch({ type: "playing/switchMute" });
	}

	private findReduxStoreFromDva(require: WebpackRequire): v3.NCMStore | null {
		try {
			type DvaApp = {
				_store: v3.NCMStore;
			};
			type DvaToolModule = {
				a: {
					inited: boolean;
					app: DvaApp | null;
					getStore(): v3.ReduxState;
					getDispatch(): v3.NCMStore["dispatch"];
				};
			};

			const dvaModule = findModule<DvaToolModule>(
				require,
				(exports: unknown): exports is DvaToolModule => {
					return (
						!!exports &&
						typeof exports === "object" &&
						"a" in exports &&
						!!exports.a &&
						typeof exports.a === "object" &&
						"getStore" in exports.a &&
						typeof exports.a.getStore === "function"
					);
				},
			);

			if (
				dvaModule?.a.inited &&
				dvaModule.a.app?._store &&
				typeof dvaModule.a.app._store.subscribe === "function"
			) {
				return dvaModule.a.app._store;
			}
		} catch (e) {
			logger.error("通过 dva-tool 寻找 Store 时发生错误:", "Driver V3", e);
		}

		return null;
	}

	private initializeAudioPlayer(require: WebpackRequire): void {
		try {
			type AudioPlayerModule = { AudioPlayer: AudioPlayer };

			const audioPlayerModule = findModule<AudioPlayerModule>(
				require,
				(exports: unknown): exports is AudioPlayerModule => {
					if (typeof exports !== "object" || exports === null) {
						return false;
					}
					if (!("AudioPlayer" in exports)) {
						return false;
					}
					const audioPlayerProp = exports.AudioPlayer;
					if (typeof audioPlayerProp !== "object" || audioPlayerProp === null) {
						return false;
					}
					return (
						"subscribePlayStatus" in audioPlayerProp &&
						typeof audioPlayerProp.subscribePlayStatus === "function"
					);
				},
			);
			if (audioPlayerModule) {
				this.audioPlayerWrapper = new AudioPlayerWrapper(
					audioPlayerModule.AudioPlayer,
				);
			} else {
				logger.warn("找不到 AudioPlayer 模块", "Driver V3");
			}
		} catch (error) {
			logger.error("获取 AudioPlayer 模块失败:", "Driver V3", error);
		}
	}

	/**
	 * 查找网易云 v3 内部私有 `Bridge` 命令通道。
	 * 核心 UI 组件（如进度条）的监听器注册在内部 `Bridge` 上，使用全局 `legacyNativeCmder`
	 * 注册同名事件会覆盖内部回调，因此优先绑定内部 `Bridge`。
	 */
	private findBridgeCommander(
		require: WebpackRequire,
	): OrpheusCommand | undefined {
		type BridgeContainerModule = { Bridge: OrpheusCommand };

		const bridgeContainer = findModule<BridgeContainerModule>(
			require,
			(exports: unknown): exports is BridgeContainerModule => {
				if (
					typeof exports !== "object" ||
					exports === null ||
					!("Bridge" in exports)
				) {
					return false;
				}
				const bridgeCandidate = exports.Bridge;
				return (
					typeof bridgeCandidate === "object" &&
					bridgeCandidate !== null &&
					"appendRegisterCall" in bridgeCandidate &&
					"call" in bridgeCandidate
				);
			},
		);

		const bridgeModule = bridgeContainer?.Bridge;
		if (bridgeModule) {
			logger.debug("使用内部 Bridge 实例注册事件", "Driver V3");
			return bridgeModule;
		}

		logger.warn(
			"未找到内部 Bridge 实例, 回退到全局 legacyNativeCmder",
			"Driver V3",
		);
		return undefined;
	}

	private initializeStorage(require: WebpackRequire): void {
		const storageContainer = findModule<v3.NcmStorageContainer>(
			require,
			(exports: unknown): exports is v3.NcmStorageContainer => {
				if (typeof exports !== "object" || exports === null) {
					return false;
				}
				if (
					!("b" in exports) ||
					typeof exports.b !== "object" ||
					exports.b === null
				) {
					return false;
				}

				const b = exports.b;
				if (
					!("lastPlaying" in b) ||
					typeof b["lastPlaying"] !== "object" ||
					b["lastPlaying"] === null
				) {
					return false;
				}

				const lastPlaying = b["lastPlaying"] as Record<string, unknown>;
				return "get" in lastPlaying && typeof lastPlaying["get"] === "function";
			},
		);

		this.storageModule = storageContainer ? storageContainer.b : null;

		if (!this.storageModule) {
			logger.warn("未找到内部存储模块", "Driver V3");
		} else if (import.meta.env.DEV) {
			window.infStorage = this.storageModule;
		}
	}
}
