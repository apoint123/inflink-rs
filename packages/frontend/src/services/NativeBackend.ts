import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type { PlaybackStatus, RepeatMode, SongInfo } from "@/types/api";
import {
	type AppMessage,
	AppMessageSchema,
	DiscordAppNameModeSchema,
	DiscordConfigSchema,
	EmptySchema,
	LogEntrySchema,
	type DiscordAppNameMode as ProtoDiscordAppNameMode,
	DiscordDisplayMode as ProtoDiscordDisplayMode,
	LogLevel as ProtoLogLevel,
	PlaybackStatus as ProtoPlaybackStatus,
	RepeatMode as ProtoRepeatMode,
	type SmtcEvent,
	SmtcEventSchema,
	UpdateMetadataSchema,
	UpdatePlayModeSchema,
	UpdatePlayStateSchema,
	UpdateTimelineSchema,
} from "../generated/inflink_pb";
import type {
	ControlMessage,
	DiscordAppNameMode,
	DiscordConfigPayload,
	DiscordDisplayMode,
} from "../types/backend";
import type { LogLevel } from "../utils/logger";
import logger from "../utils/logger";

const NATIVE_API_PREFIX = "inflink.";

interface NativeApiMap {
	initialize: (args?: []) => void;
	terminate: (args?: []) => void;
	registerLogger: (args: [callback: (buffer: ArrayBuffer) => void]) => void;
	registerEventCallback: (
		args: [callback: (buffer: ArrayBuffer) => void],
	) => void;
	setLogLevel: (args: [level: LogLevel]) => void;
	dispatch: (
		args: [size: number, callback: (buffer: ArrayBuffer) => void],
	) => string | undefined;
}

const LOG_LEVEL_MAP: Readonly<Record<ProtoLogLevel, LogLevel>> = {
	[ProtoLogLevel.ERROR]: "error",
	[ProtoLogLevel.WARN]: "warn",
	[ProtoLogLevel.INFO]: "info",
	[ProtoLogLevel.DEBUG]: "debug",
	[ProtoLogLevel.TRACE]: "trace",
};

const REPEAT_MODE_MAP: Readonly<Record<RepeatMode, ProtoRepeatMode>> = {
	None: ProtoRepeatMode.NONE,
	Track: ProtoRepeatMode.TRACK,
	List: ProtoRepeatMode.LIST,
	AI: ProtoRepeatMode.AI,
};

const DISCORD_DISPLAY_MODE_MAP: Readonly<
	Record<DiscordDisplayMode, ProtoDiscordDisplayMode>
> = {
	Name: ProtoDiscordDisplayMode.NAME,
	State: ProtoDiscordDisplayMode.STATE,
	Details: ProtoDiscordDisplayMode.DETAILS,
};

function toProtoDiscordAppNameMode(
	mode: DiscordAppNameMode,
): ProtoDiscordAppNameMode {
	switch (mode.type) {
		case "Default":
			return create(DiscordAppNameModeSchema, {
				mode: { case: "defaultName", value: create(EmptySchema) },
			});
		case "Song":
			return create(DiscordAppNameModeSchema, {
				mode: { case: "song", value: create(EmptySchema) },
			});
		case "Artist":
			return create(DiscordAppNameModeSchema, {
				mode: { case: "artist", value: create(EmptySchema) },
			});
		case "Album":
			return create(DiscordAppNameModeSchema, {
				mode: { case: "album", value: create(EmptySchema) },
			});
		case "Custom":
			return create(DiscordAppNameModeSchema, {
				mode: { case: "custom", value: mode.value },
			});
	}
}

function toControlMessage(event: SmtcEvent): ControlMessage | null {
	switch (event.event.case) {
		case "play":
			return { type: "Play" };
		case "pause":
			return { type: "Pause" };
		case "stop":
			return { type: "Stop" };
		case "nextSong":
			return { type: "NextSong" };
		case "previousSong":
			return { type: "PreviousSong" };
		case "toggleShuffle":
			return { type: "ToggleShuffle" };
		case "toggleRepeat":
			return { type: "ToggleRepeat" };
		case "seekPositionMs":
			return { type: "Seek", position_ms: event.event.value };
		case undefined:
			return null;
	}
}

class NativeBackend {
	private isActive = false;
	private updateGeneration = 0;
	private beforeunloadRegistered = false;
	private controlHandler: ((msg: ControlMessage) => void) | null = null;

	private call<K extends keyof NativeApiMap>(
		func: K,
		...args: Parameters<NativeApiMap[K]>
	): ReturnType<NativeApiMap[K]> {
		const nativeArgs = args[0] ?? [];
		return betterncm_native.native_plugin.call<ReturnType<NativeApiMap[K]>>(
			`${NATIVE_API_PREFIX}${func}`,
			nativeArgs,
		);
	}

	/**
	 * 编码并通过 `inflink.dispatch` 向后端发送 Protobuf 命令。
	 *
	 * 仅在后端明确返回空字符串时视为成功；非空字符串为错误信息，
	 * 缺失响应（如后端返回空指针被宿主转为 `undefined`）或其他非字符串值均视为失败。
	 */
	private sendCommand(label: string, msg: AppMessage): boolean {
		if (!this.isActive) {
			return false;
		}

		const bytes = toBinary(AppMessageSchema, msg);
		if (bytes.byteLength === 0) {
			logger.error(`命令 '${label}' 编码结果为空。`, "Native Bridge");
			return false;
		}

		const error = this.call("dispatch", [
			bytes.byteLength,
			(target: ArrayBuffer) => {
				new Uint8Array(target).set(bytes);
			},
		]);

		if (error === "") {
			return true;
		}

		if (typeof error === "string") {
			logger.error(
				`后端执行命令 '${label}' 时发生错误:`,
				"Native Bridge",
				error,
			);
		} else {
			logger.error(
				`后端执行命令 '${label}' 未返回有效响应:`,
				"Native Bridge",
				error,
			);
		}

		return false;
	}

	/**
	 * 连接后端（幂等）。
	 *
	 * dispatcher 与 SMTC 会话随页面常驻：SMTC/Discord 的开关只是隐藏会话或
	 * 断开 RPC，不会走到 terminate，因此重复调用 initialize 时不必重建后端，
	 * 只需重新注册回调 —— control_handler 可能绑定的是新的 adapter 实例，
	 * 后端只保留最后一次注册的回调。
	 */
	public initialize(control_handler: (msg: ControlMessage) => void) {
		if (!this.isActive) {
			// 防御性终止: 清理上一次生命周期可能残留的后端状态
			this.call("terminate");
			this.isActive = true;
			this.call("initialize");
		}

		this.controlHandler = control_handler;
		this.registerLogger();
		this.registerEventCallback();

		if (!this.beforeunloadRegistered) {
			this.beforeunloadRegistered = true;
			window.addEventListener("beforeunload", () => {
				if (this.isActive) {
					this.updateGeneration++;
					this.disableDiscordRpc();
					this.disableSmtcSession();
					this.call("terminate");
					this.isActive = false;
					logger.info("页面卸载，已终止后端", "Native Bridge");
				}
			});
		}
	}

	private registerEventCallback() {
		// 后端会在回调返回后立即 neuter 传入的 ArrayBuffer，必须在同步路径内完成解码。
		const eventCallback = (buffer: ArrayBuffer) => {
			try {
				const event = fromBinary(SmtcEventSchema, new Uint8Array(buffer));
				const msg = toControlMessage(event);
				if (msg) {
					this.controlHandler?.(msg);
				}
			} catch (e) {
				logger.error("解析后端事件失败:", "Native Bridge", e);
			}
		};

		this.call("registerEventCallback", [eventCallback]);
	}

	public setBackendLogLevel(level: LogLevel) {
		this.call("setLogLevel", [level]);
		logger.info(`设置后端日志级别为: ${level}`, "Native Bridge");
	}

	private registerLogger() {
		// 后端会在回调返回后立即 neuter 传入的 ArrayBuffer，必须在同步路径内完成解码。
		const logCallback = (buffer: ArrayBuffer) => {
			try {
				const entry = fromBinary(LogEntrySchema, new Uint8Array(buffer));
				const level = LOG_LEVEL_MAP[entry.level];

				if (!level) {
					logger.log(`[InfLink BE|${entry.target}] ${entry.message}`);
					return;
				}

				const pluginPart = "InfLink BE";
				const sourcePart = entry.target;

				const badgePluginCss = [
					"color: white",
					"background-color: #946143ff",
					"padding: 1px 4px",
					"border-radius: 3px 0 0 3px",
					"font-weight: bold",
				].join(";");

				const badgeSourceCss = [
					"color: white",
					"background-color: #5a6268",
					"padding: 1px 4px",
					"border-radius: 0 3px 3px 0",
				].join(";");

				const logMethod = console[level] ?? console.log;
				logMethod(
					`%c${pluginPart}%c${sourcePart}`,
					badgePluginCss,
					badgeSourceCss,
					entry.message,
				);
			} catch (e) {
				logger.error("解析后端日志失败:", "Native Bridge", e);
			}
		};
		this.call("registerLogger", [logCallback]);
	}

	public enableSmtcSession() {
		if (!this.isActive) return;
		this.sendCommand(
			"EnableSmtc",
			create(AppMessageSchema, {
				command: { case: "enableSmtc", value: create(EmptySchema) },
			}),
		);
		logger.info("启用 SMTC 会话", "Native Bridge");
	}

	public disableSmtcSession() {
		if (!this.isActive) return;
		this.sendCommand(
			"DisableSmtc",
			create(AppMessageSchema, {
				command: { case: "disableSmtc", value: create(EmptySchema) },
			}),
		);
		logger.info("禁用 SMTC 会话", "Native Bridge");
	}

	public enableDiscordRpc() {
		if (!this.isActive) return;
		this.sendCommand(
			"EnableDiscord",
			create(AppMessageSchema, {
				command: { case: "enableDiscord", value: create(EmptySchema) },
			}),
		);
		logger.info("启用 Discord RPC", "Native Bridge");
	}

	public disableDiscordRpc() {
		if (!this.isActive) return;
		this.sendCommand(
			"DisableDiscord",
			create(AppMessageSchema, {
				command: { case: "disableDiscord", value: create(EmptySchema) },
			}),
		);
		logger.info("禁用 Discord RPC", "Native Bridge");
	}

	public updateDiscordConfig(config: DiscordConfigPayload) {
		if (!this.isActive) return;
		this.sendCommand(
			"DiscordConfig",
			create(AppMessageSchema, {
				command: {
					case: "discordConfig",
					value: create(DiscordConfigSchema, {
						showWhenPaused: config.showWhenPaused,
						displayMode: DISCORD_DISPLAY_MODE_MAP[config.displayMode],
						appNameMode: toProtoDiscordAppNameMode(config.appNameMode),
					}),
				},
			}),
		);
		logger.debug(`更新 Discord 配置`, "Native Bridge", config);
	}

	/**
	 * 发送当前歌曲的元数据（含可选封面字节）。
	 *
	 * @returns 后端是否确认接收。等待封面期间有更新的更新插了进来、或后端
	 * 返回错误时返回 false —— 调用方不应据此更新"已送达"状态。
	 */
	public async update(songInfo: SongInfo): Promise<boolean> {
		if (!this.isActive) return false;

		this.updateGeneration++;
		const generation = this.updateGeneration;

		let coverBytes: Uint8Array | undefined;

		if (songInfo.cover?.blob) {
			try {
				coverBytes = new Uint8Array(await songInfo.cover.blob.arrayBuffer());
			} catch (e) {
				logger.warn(
					`读取封面二进制数据失败: ${(e as Error).message}`,
					"Native Bridge",
				);
			}

			// 等待封面期间可能发生更新覆盖或后端终止
			if (!this.isActive || generation !== this.updateGeneration) return false;
		}

		return this.dispatchMetadata(songInfo, coverBytes);
	}

	private dispatchMetadata(
		songInfo: SongInfo,
		coverBytes: Uint8Array | undefined,
	): boolean {
		const hasCoverBytes = coverBytes !== undefined && coverBytes.byteLength > 0;
		const metadata = create(UpdateMetadataSchema, {
			songName: songInfo.songName,
			authorName: songInfo.authorName,
			albumName: songInfo.albumName,
			...(songInfo.cover?.url ? { coverUrl: songInfo.cover.url } : {}),
			...(typeof songInfo.ncmId === "number" &&
			Number.isFinite(songInfo.ncmId) &&
			songInfo.ncmId >= 0
				? { ncmId: BigInt(Math.trunc(songInfo.ncmId)) }
				: {}),
			...(typeof songInfo.duration === "number" &&
			Number.isFinite(songInfo.duration)
				? { duration: songInfo.duration }
				: {}),
			...(hasCoverBytes ? { coverBytes } : {}),
		});

		const ok = this.sendCommand(
			"UpdateMetadata",
			create(AppMessageSchema, {
				command: { case: "updateMetadata", value: metadata },
			}),
		);

		if (ok && hasCoverBytes) {
			logger.debug(
				`封面二进制数据已随命令送达后端 (${coverBytes.byteLength} 字节)`,
				"Native Bridge",
			);
		}

		return ok;
	}

	public updatePlayState(status: PlaybackStatus) {
		const protoStatus =
			status === "Playing"
				? ProtoPlaybackStatus.PLAYING
				: ProtoPlaybackStatus.PAUSED;
		this.sendCommand(
			"UpdatePlayState",
			create(AppMessageSchema, {
				command: {
					case: "updatePlayState",
					value: create(UpdatePlayStateSchema, { status: protoStatus }),
				},
			}),
		);
	}

	public updateTimeline(timeline: { currentTime: number; totalTime: number }) {
		this.sendCommand(
			"UpdateTimeline",
			create(AppMessageSchema, {
				command: {
					case: "updateTimeline",
					value: create(UpdateTimelineSchema, {
						currentTime: timeline.currentTime,
						totalTime: timeline.totalTime,
					}),
				},
			}),
		);
	}

	public updatePlayMode(playMode: {
		isShuffling: boolean;
		repeatMode: RepeatMode;
	}) {
		this.sendCommand(
			"UpdatePlayMode",
			create(AppMessageSchema, {
				command: {
					case: "updatePlayMode",
					value: create(UpdatePlayModeSchema, {
						isShuffling: playMode.isShuffling,
						repeatMode: REPEAT_MODE_MAP[playMode.repeatMode],
					}),
				},
			}),
		);
	}
}

export const NativeBackendInstance = new NativeBackend();
