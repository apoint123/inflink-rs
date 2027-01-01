import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { createStore, Provider } from "jotai";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { INcmAdapter } from "@/adapters/adapter";
import {
	type AppMessage,
	AppMessageSchema,
	EmptySchema,
	SmtcEventSchema,
} from "@/generated/inflink_pb";
import type {
	PlaybackEventMap,
	PlaybackStatus,
	PlayMode,
	SongInfo,
	TimelineInfo,
	VolumeInfo,
} from "@/types/api";
import { TypedEventTarget } from "@/utils/TypedEventTarget";

type CommandCase = AppMessage["command"]["case"];

interface DispatchedRecord {
	kind: CommandCase;
	message: AppMessage;
}

class MockNcmAdapter
	extends TypedEventTarget<PlaybackEventMap>
	implements INcmAdapter
{
	public currentSong: SongInfo | null = null;
	public playbackStatus: PlaybackStatus = "Paused";
	public timeline: TimelineInfo | null = null;
	public playMode: PlayMode = { isShuffling: false, repeatMode: "None" };
	public volume: VolumeInfo = { volume: 1, isMuted: false };

	public readonly play = vi.fn();
	public readonly pause = vi.fn();
	public readonly stop = vi.fn();
	public readonly nextSong = vi.fn();
	public readonly previousSong = vi.fn();
	public readonly seekTo = vi.fn();
	public readonly toggleShuffle = vi.fn();
	public readonly toggleRepeat = vi.fn();
	public readonly setRepeatMode = vi.fn();
	public readonly setVolume = vi.fn();
	public readonly toggleMute = vi.fn();
	public readonly getResolvedCurrentSongInfo = vi.fn<
		() => Promise<SongInfo | null>
	>(() => Promise.resolve(this.currentSong));

	public initialize = vi.fn(() => Promise.resolve());
	public dispose = vi.fn();
	public hasNativeSmtcSupport = vi.fn(() => false);
	public setInternalLogging = vi.fn();
	public setResolution = vi.fn();

	public getCurrentSongInfo(): SongInfo | null {
		return this.currentSong;
	}

	public getPlaybackStatus(): PlaybackStatus {
		return this.playbackStatus;
	}

	public getTimelineInfo(): TimelineInfo | null {
		return this.timeline;
	}

	public getPlayMode(): PlayMode {
		return this.playMode;
	}

	public getVolumeInfo(): VolumeInfo {
		return this.volume;
	}

	public emitSongChange(song: SongInfo): void {
		this.currentSong = song;
		this.dispatch("songChange", song);
	}
}

function makeSong(overrides: Partial<SongInfo> = {}): SongInfo {
	return {
		songName: "Song A",
		authorName: "Artist A",
		albumName: "Album A",
		ncmId: 1001,
		duration: 180_000,
		cover: { url: "https://example.com/a.jpg" },
		...overrides,
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const buf = new ArrayBuffer(bytes.byteLength);
	new Uint8Array(buf).set(bytes);
	return buf;
}

function createBlobWithArrayBuffer(bytes: Uint8Array): Blob {
	return {
		arrayBuffer: () => Promise.resolve(toArrayBuffer(bytes)),
	} as unknown as Blob;
}

interface NativeMock {
	dispatched: DispatchedRecord[];
	nativeCalls: string[];
	eventCallback: ((buffer: ArrayBuffer) => void) | null;
	setDispatchResult: (fn: (msg: AppMessage) => string) => void;
	kinds: () => CommandCase[];
}

function installNativeMock(): NativeMock {
	const dispatched: DispatchedRecord[] = [];
	const nativeCalls: string[] = [];
	let dispatchResult: (msg: AppMessage) => string = () => "";

	const mock: NativeMock = {
		dispatched,
		nativeCalls,
		eventCallback: null,
		setDispatchResult: (fn) => {
			dispatchResult = fn;
		},
		kinds: () => dispatched.map((entry) => entry.kind),
	};

	(globalThis as Record<string, unknown>).betterncm_native = {
		native_plugin: {
			call: (name: string, args: unknown[]) => {
				nativeCalls.push(name);
				if (name === "inflink.registerEventCallback") {
					mock.eventCallback = args[0] as (buffer: ArrayBuffer) => void;
					return undefined;
				}
				if (name === "inflink.dispatch") {
					const [size, fill] = args as [number, (buf: ArrayBuffer) => void];
					const buffer = new ArrayBuffer(size);
					fill(buffer);
					const message = fromBinary(AppMessageSchema, new Uint8Array(buffer));
					dispatched.push({ kind: message.command.case, message });
					return dispatchResult(message);
				}
				return undefined;
			},
		},
	};

	return mock;
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 4; i++) {
		await Promise.resolve();
	}
	act(() => {});
	for (let i = 0; i < 4; i++) {
		await Promise.resolve();
	}
}

interface HarnessProps {
	useHook: (state: {
		adapter: INcmAdapter | null;
		status: "loading" | "ready" | "error";
		error: Error | null;
	}) => void;
	adapter: INcmAdapter;
	status: "loading" | "ready" | "error";
}

function Harness({ useHook, adapter, status }: HarnessProps) {
	useHook({ adapter, status, error: null });
	return null;
}

async function setupHarness() {
	vi.resetModules();
	const native = installNativeMock();
	const storeModule = await import("@/store");
	const { useBackendConnection } = await import("@/hooks/useBackendConnection");
	const jotaiStore = createStore();
	const adapter = new MockNcmAdapter();
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root: Root = createRoot(container);

	async function mount(status: "loading" | "ready" | "error" = "ready") {
		act(() => {
			root.render(
				createElement(
					Provider,
					{ store: jotaiStore },
					createElement(Harness, {
						useHook: useBackendConnection,
						adapter,
						status,
					}),
				),
			);
		});
		await flushMicrotasks();
	}

	function unmount() {
		act(() => {
			root.unmount();
		});
		container.remove();
	}

	return { native, storeModule, jotaiStore, adapter, mount, unmount };
}

describe("useBackendConnection 竞态与显示时序不变量", () => {
	let activeUnmount: (() => void) | null = null;

	beforeEach(() => {
		(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
		localStorage.clear();
		activeUnmount = null;
	});

	afterEach(() => {
		if (activeUnmount) {
			activeUnmount();
			activeUnmount = null;
		}
		delete (globalThis as Record<string, unknown>).betterncm_native;
	});

	it("冷启动已有歌曲时，必须先送达 UpdateMetadata 再发出 EnableSmtc", async () => {
		const h = await setupHarness();
		activeUnmount = h.unmount;

		const song = makeSong({ songName: "Boot Song", ncmId: 2001 });
		const pendingResolve = deferred<SongInfo | null>();
		h.adapter.currentSong = song;
		h.adapter.getResolvedCurrentSongInfo.mockReturnValueOnce(
			pendingResolve.promise,
		);
		h.jotaiStore.set(h.storeModule.smtcEnabledAtom, true);

		await h.mount();
		// 补发元数据尚未完成时不得提前亮卡
		expect(h.native.kinds()).not.toContain("enableSmtc");

		act(() => {
			pendingResolve.resolve(song);
		});
		await flushMicrotasks();

		const metaIdx = h.native.kinds().indexOf("updateMetadata");
		const enableIdx = h.native.kinds().indexOf("enableSmtc");
		expect(metaIdx).toBeGreaterThanOrEqual(0);
		expect(enableIdx).toBeGreaterThan(metaIdx);
	});

	it("无歌曲时不发出 EnableSmtc，直到 songChange 送达元数据后才亮卡", async () => {
		const h = await setupHarness();
		activeUnmount = h.unmount;

		h.jotaiStore.set(h.storeModule.smtcEnabledAtom, true);
		await h.mount();
		expect(h.native.kinds()).not.toContain("enableSmtc");

		act(() => {
			h.adapter.emitSongChange(
				makeSong({ songName: "Late Song", ncmId: 3001 }),
			);
		});
		await flushMicrotasks();

		const metaIdx = h.native.kinds().indexOf("updateMetadata");
		const enableIdx = h.native.kinds().indexOf("enableSmtc");
		expect(metaIdx).toBeGreaterThanOrEqual(0);
		expect(enableIdx).toBeGreaterThan(metaIdx);
	});

	it("封面异步解析乱序完成时，旧曲目更新会被丢弃且不会抢先亮卡", async () => {
		const h = await setupHarness();
		activeUnmount = h.unmount;

		h.jotaiStore.set(h.storeModule.smtcEnabledAtom, true);
		await h.mount();

		const oldCover = deferred<ArrayBuffer>();
		const newCover = deferred<ArrayBuffer>();
		const songA = makeSong({
			songName: "Old Song",
			ncmId: 4001,
			cover: {
				url: "https://example.com/old.jpg",
				blob: { arrayBuffer: () => oldCover.promise } as unknown as Blob,
			},
		});
		const songB = makeSong({
			songName: "New Song",
			ncmId: 4002,
			cover: {
				url: "https://example.com/new.jpg",
				blob: { arrayBuffer: () => newCover.promise } as unknown as Blob,
			},
		});

		act(() => {
			h.adapter.emitSongChange(songA);
			h.adapter.emitSongChange(songB);
		});
		await flushMicrotasks();

		expect(h.native.kinds()).not.toContain("updateMetadata");
		expect(h.native.kinds()).not.toContain("enableSmtc");

		// 新歌封面先完成
		act(() => {
			newCover.resolve(new Uint8Array([1, 2, 3]).buffer);
		});
		await flushMicrotasks();

		// 旧歌封面迟到完成，不应覆盖后端
		act(() => {
			oldCover.resolve(new Uint8Array([9, 9, 9]).buffer);
		});
		await flushMicrotasks();

		const metaUpdates = h.native.dispatched.filter(
			(d) => d.kind === "updateMetadata",
		);
		expect(metaUpdates).toHaveLength(1);
		expect(metaUpdates[0]?.message.command.case).toBe("updateMetadata");
		if (metaUpdates[0]?.message.command.case === "updateMetadata") {
			expect(metaUpdates[0].message.command.value.songName).toBe("New Song");
			expect(metaUpdates[0].message.command.value.ncmId).toBe(4002n);
		}
		expect(h.native.kinds().filter((k) => k === "enableSmtc")).toHaveLength(1);
	});

	it("关闭 SMTC 期间持续跟进曲目，重开时直接 EnableSmtc 且不重复补发元数据", async () => {
		const h = await setupHarness();
		activeUnmount = h.unmount;

		const songA = makeSong({ songName: "First", ncmId: 5001 });
		const songB = makeSong({ songName: "Second", ncmId: 5002 });
		h.adapter.currentSong = songA;
		h.jotaiStore.set(h.storeModule.smtcEnabledAtom, true);
		await h.mount();

		expect(h.native.kinds()).toContain("enableSmtc");
		h.native.dispatched.length = 0;
		h.adapter.getResolvedCurrentSongInfo.mockClear();

		// 关闭 SMTC
		act(() => {
			h.jotaiStore.set(h.storeModule.smtcEnabledAtom, false);
		});
		await flushMicrotasks();
		expect(h.native.kinds()).toContain("disableSmtc");
		h.native.dispatched.length = 0;

		// 隐藏期间切歌：照常写入 UpdateMetadata，但不发出 EnableSmtc
		act(() => {
			h.adapter.emitSongChange(songB);
		});
		await flushMicrotasks();
		expect(h.native.kinds()).toContain("updateMetadata");
		expect(h.native.kinds()).not.toContain("enableSmtc");
		h.native.dispatched.length = 0;

		// 重新开启：会话里已是 songB，直接亮卡而不补发元数据
		act(() => {
			h.jotaiStore.set(h.storeModule.smtcEnabledAtom, true);
		});
		await flushMicrotasks();
		expect(h.adapter.getResolvedCurrentSongInfo).not.toHaveBeenCalled();
		expect(h.native.kinds()).not.toContain("updateMetadata");
		expect(h.native.kinds()).toContain("enableSmtc");
	});

	it("后端拒绝 UpdateMetadata 时不更新已送达状态且不发出 EnableSmtc", async () => {
		const h = await setupHarness();
		activeUnmount = h.unmount;

		h.native.setDispatchResult((msg) =>
			msg.command.case === "updateMetadata" ? "decode error" : "",
		);
		h.jotaiStore.set(h.storeModule.smtcEnabledAtom, true);
		await h.mount();

		act(() => {
			h.adapter.emitSongChange(
				makeSong({ songName: "Broken Song", ncmId: 6001 }),
			);
		});
		await flushMicrotasks();

		expect(h.native.kinds()).not.toContain("enableSmtc");
	});

	it("封面解析完成后若当前进度已推进，会在亮卡前补发 UpdateTimeline", async () => {
		const h = await setupHarness();
		activeUnmount = h.unmount;

		h.adapter.timeline = { currentTime: 42_000, totalTime: 180_000 };
		h.jotaiStore.set(h.storeModule.smtcEnabledAtom, true);
		await h.mount();

		act(() => {
			h.adapter.emitSongChange(
				makeSong({
					songName: "Resume Song",
					ncmId: 7001,
					cover: {
						url: "https://example.com/resume.jpg",
						blob: createBlobWithArrayBuffer(new Uint8Array([0xff, 0xd8])),
					},
				}),
			);
		});
		await flushMicrotasks();

		const kinds = h.native.kinds();
		const metaIdx = kinds.indexOf("updateMetadata");
		const timelineIdx = kinds.indexOf("updateTimeline");
		const enableIdx = kinds.indexOf("enableSmtc");

		expect(metaIdx).toBeGreaterThanOrEqual(0);
		expect(timelineIdx).toBeGreaterThan(metaIdx);
		expect(enableIdx).toBeGreaterThan(timelineIdx);

		const timelineMsg = h.native.dispatched[timelineIdx]?.message;
		expect(timelineMsg?.command.case).toBe("updateTimeline");
		if (timelineMsg?.command.case === "updateTimeline") {
			expect(timelineMsg.command.value.currentTime).toBe(42_000);
		}
	});

	it("双关期间仍初始化后端并持续跟进曲目元数据", async () => {
		const h = await setupHarness();
		activeUnmount = h.unmount;

		h.jotaiStore.set(h.storeModule.smtcEnabledAtom, false);
		h.jotaiStore.set(h.storeModule.discordEnabledAtom, false);
		await h.mount();

		expect(h.native.nativeCalls).toContain("inflink.initialize");
		expect(h.native.kinds()).toContain("disableSmtc");
		expect(h.native.kinds()).toContain("disableDiscord");
		h.native.dispatched.length = 0;

		act(() => {
			h.adapter.emitSongChange(
				makeSong({ songName: "Silent Song", ncmId: 8001 }),
			);
		});
		await flushMicrotasks();

		expect(h.native.kinds()).toContain("updateMetadata");
		expect(h.native.kinds()).not.toContain("enableSmtc");
	});

	it("后端派发的 Protobuf SmtcEvent 能正确路由至 adapter 控制方法", async () => {
		const h = await setupHarness();
		activeUnmount = h.unmount;

		await h.mount();
		expect(h.native.eventCallback).toBeTypeOf("function");

		const emit = (bytes: Uint8Array) => {
			h.native.eventCallback?.(toArrayBuffer(bytes));
		};

		emit(
			toBinary(
				SmtcEventSchema,
				create(SmtcEventSchema, {
					event: { case: "play", value: create(EmptySchema) },
				}),
			),
		);
		emit(
			toBinary(
				SmtcEventSchema,
				create(SmtcEventSchema, {
					event: { case: "pause", value: create(EmptySchema) },
				}),
			),
		);
		emit(
			toBinary(
				SmtcEventSchema,
				create(SmtcEventSchema, {
					event: { case: "nextSong", value: create(EmptySchema) },
				}),
			),
		);
		emit(
			toBinary(
				SmtcEventSchema,
				create(SmtcEventSchema, {
					event: { case: "seekPositionMs", value: 12_345 },
				}),
			),
		);

		expect(h.adapter.play).toHaveBeenCalledTimes(1);
		expect(h.adapter.pause).toHaveBeenCalledTimes(1);
		expect(h.adapter.nextSong).toHaveBeenCalledTimes(1);
		expect(h.adapter.seekTo).toHaveBeenCalledWith(12_345);
	});

	it("页面卸载后迟到的封面解析与状态事件不再向后端派发命令", async () => {
		const h = await setupHarness();
		activeUnmount = h.unmount;

		h.jotaiStore.set(h.storeModule.smtcEnabledAtom, true);
		await h.mount();

		const pendingCover = deferred<ArrayBuffer>();
		act(() => {
			h.adapter.emitSongChange(
				makeSong({
					songName: "Unloading Song",
					ncmId: 9001,
					cover: {
						url: "https://example.com/unload.jpg",
						blob: {
							arrayBuffer: () => pendingCover.promise,
						} as unknown as Blob,
					},
				}),
			);
		});
		await flushMicrotasks();
		h.native.dispatched.length = 0;

		window.dispatchEvent(new Event("beforeunload"));
		h.native.dispatched.length = 0;

		// 卸载后在途封面完成以及后续状态变更都不应再调用 inflink.dispatch
		act(() => {
			pendingCover.resolve(new Uint8Array([1, 2, 3]).buffer);
			h.adapter.dispatch("playStateChange", "Playing");
			h.adapter.dispatch("timelineUpdate", {
				currentTime: 5_000,
				totalTime: 180_000,
			});
		});
		await flushMicrotasks();

		expect(h.native.dispatched).toHaveLength(0);
	});
});
