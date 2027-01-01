/**
 * 面向真实网易云音乐客户端的稳定性与边界 E2E 测试套件。
 *
 * 覆盖：隐藏期切歌重开零闪现、封面分辨率切换、播放模式切换、
 * 连续 `Page.reload` 生命周期与隐藏窗口无泄漏、以及 Mock Discord IPC 配置切换。
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { CdpClient } from "../lib/cdp.ts";
import { MockDiscordIpcServer } from "../lib/discord-mock.ts";
import {
	probeCmd,
	probeSnapshot,
	probeWait,
	probeWindow,
	startProbeRecord,
} from "../lib/probe.ts";
import { resolveCdpPort } from "./helpers.ts";
import {
	type ApiPlayMode,
	type ApiSongInfo,
	type ApiVolumeInfo,
	ensureSilenced,
	FADE_OUT_WAIT_MS,
	findFatalBackendLogs,
	isCdpReachable,
	STORAGE_KEYS,
	setStorage,
	switchToNextSong,
	waitPauseFadeOut,
} from "./ncm-helpers.ts";

interface SavedStabilityState {
	smtcEnabled: string | null;
	discordEnabled: string | null;
	discordShowPaused: string | null;
	discordDisplayMode: string | null;
	discordAppNameModeType: string | null;
	discordCustomAppNameText: string | null;
	resolution: string | null;
	backendLogLevel: string | null;
	playbackStatus: string;
	positionMs: number | null;
	volume: ApiVolumeInfo;
	playMode: ApiPlayMode;
}

const cdpPort = resolveCdpPort();

describe("InfLink-rs E2E stability", () => {
	let available = false;
	let skipReason = "CDP 不可用";
	let muteReady = false;
	let muteSkipReason = "尚未完成静音保护检查";
	let cdp: CdpClient | null = null;
	let saved: SavedStabilityState | null = null;
	let discordMock: MockDiscordIpcServer | null = null;
	let discordPipeBusy = false;

	before(async () => {
		available = await isCdpReachable(cdpPort);
		if (!available) {
			skipReason = `端口 ${cdpPort} 未检测到运行中的网易云 CDP 实例，跳过稳定性测试`;
			return;
		}

		const connected = await CdpClient.connect(cdpPort);
		cdp = connected.client;

		await cdp.waitFor<boolean>("Boolean(window.InfLinkApi)", {
			timeoutMs: 15_000,
			label: "等待 window.InfLinkApi 就绪",
		});

		saved = await cdp.eval<SavedStabilityState>(`(() => ({
			smtcEnabled: localStorage.getItem(${JSON.stringify(STORAGE_KEYS.smtcEnabled)}),
			discordEnabled: localStorage.getItem(${JSON.stringify(STORAGE_KEYS.discordEnabled)}),
			discordShowPaused: localStorage.getItem(${JSON.stringify(STORAGE_KEYS.discordShowPaused)}),
			discordDisplayMode: localStorage.getItem(${JSON.stringify(STORAGE_KEYS.discordDisplayMode)}),
			discordAppNameModeType: localStorage.getItem(${JSON.stringify(STORAGE_KEYS.discordAppNameModeType)}),
			discordCustomAppNameText: localStorage.getItem(${JSON.stringify(STORAGE_KEYS.discordCustomAppNameText)}),
			resolution: localStorage.getItem(${JSON.stringify(STORAGE_KEYS.resolution)}),
			backendLogLevel: localStorage.getItem(${JSON.stringify(STORAGE_KEYS.backendLogLevel)}),
			playbackStatus: window.InfLinkApi.getPlaybackStatus(),
			positionMs: window.InfLinkApi.getTimeline() ? window.InfLinkApi.getTimeline().currentTime : null,
			volume: window.InfLinkApi.getVolume(),
			playMode: window.InfLinkApi.getPlayMode()
		}))()`);

		await setStorage(cdp, STORAGE_KEYS.smtcEnabled, "true");
		await setStorage(
			cdp,
			STORAGE_KEYS.backendLogLevel,
			JSON.stringify("debug"),
		);
		cdp.clearLogs();

		const mock = new MockDiscordIpcServer();
		try {
			await mock.start();
			discordMock = mock;
		} catch {
			discordPipeBusy = true;
		}
	});

	after(async () => {
		if (cdp && saved) {
			try {
				await setStorage(cdp, STORAGE_KEYS.smtcEnabled, saved.smtcEnabled);
				await setStorage(
					cdp,
					STORAGE_KEYS.discordEnabled,
					saved.discordEnabled,
				);
				await setStorage(
					cdp,
					STORAGE_KEYS.discordShowPaused,
					saved.discordShowPaused,
				);
				await setStorage(
					cdp,
					STORAGE_KEYS.discordDisplayMode,
					saved.discordDisplayMode,
				);
				await setStorage(
					cdp,
					STORAGE_KEYS.discordAppNameModeType,
					saved.discordAppNameModeType,
				);
				await setStorage(
					cdp,
					STORAGE_KEYS.discordCustomAppNameText,
					saved.discordCustomAppNameText,
				);
				await setStorage(cdp, STORAGE_KEYS.resolution, saved.resolution);
				await setStorage(
					cdp,
					STORAGE_KEYS.backendLogLevel,
					saved.backendLogLevel,
				);

				await cdp.waitFor<boolean>("Boolean(window.InfLinkApi)", {
					timeoutMs: 10_000,
					pollMs: 100,
				});
				await ensureSilenced(cdp);

				// 还原播放模式
				const curMode = await cdp.eval<ApiPlayMode>(
					"window.InfLinkApi.getPlayMode()",
				);
				if (curMode.isShuffling !== saved.playMode.isShuffling) {
					await cdp.eval("window.InfLinkApi.toggleShuffle()");
				}
				if (curMode.repeatMode !== saved.playMode.repeatMode) {
					await cdp.eval(
						`window.InfLinkApi.setRepeatMode(${JSON.stringify(saved.playMode.repeatMode)})`,
					);
				}

				const curStatus = await cdp.eval<string>(
					"window.InfLinkApi.getPlaybackStatus()",
				);
				if (saved.playbackStatus === "Paused") {
					if (curStatus === "Playing") {
						await waitPauseFadeOut(cdp);
					} else if (!saved.volume.isMuted && saved.volume.volume > 0) {
						await new Promise((resolve) =>
							setTimeout(resolve, FADE_OUT_WAIT_MS),
						);
					}
				} else if (saved.playbackStatus === "Playing") {
					await cdp.eval("window.InfLinkApi.play()");
				}
				if (typeof saved.positionMs === "number" && saved.positionMs >= 0) {
					await cdp.eval(
						`window.InfLinkApi.seekTo(${Math.round(saved.positionMs)})`,
					);
				}

				await cdp.eval(`window.InfLinkApi.setVolume(${saved.volume.volume})`);
				await cdp
					.waitFor<boolean>(
						`Math.abs(window.InfLinkApi.getVolume().volume - ${saved.volume.volume}) < 0.05`,
						{ timeoutMs: 2_000, pollMs: 100 },
					)
					.catch(() => {});
				const curVol = await cdp.eval<ApiVolumeInfo>(
					"window.InfLinkApi.getVolume()",
				);
				if (curVol.isMuted !== saved.volume.isMuted) {
					await cdp.eval("window.InfLinkApi.toggleMute()");
				}
			} catch {
				// 恢复失败不影响测试清理收尾
			}
		}

		cdp?.close();
		if (discordMock) {
			await discordMock.close();
		}
	});

	it("音量静音归零保护（失败则跳过后续稳定性测试）", async (t) => {
		if (!available || !cdp) {
			muteSkipReason = skipReason;
			return t.skip(skipReason);
		}
		if (!(await ensureSilenced(cdp))) {
			muteReady = false;
			muteSkipReason = "未能将网易云设为静音且音量归零，跳过后续稳定性测试";
			return t.skip(muteSkipReason);
		}
		const statusBefore = await cdp.eval<string>(
			"window.InfLinkApi.getPlaybackStatus()",
		);
		if (statusBefore === "Playing") {
			await waitPauseFadeOut(cdp);
		}
		muteReady = true;
	});

	it("隐藏期切歌后重开 SMTC，首个可见快照立即展示新歌", async (t) => {
		if (!available || !cdp) return t.skip(skipReason);
		if (!muteReady) return t.skip(muteSkipReason);

		const beforeSong = await cdp.eval<ApiSongInfo | null>(
			"window.InfLinkApi.getCurrentSong()",
		);
		if (!beforeSong) return t.skip("当前网易云未加载任何曲目");

		await setStorage(cdp, STORAGE_KEYS.smtcEnabled, "false");
		const hidden = await probeWait({ visible: false, timeoutMs: 5_000 });
		assert.equal(hidden.matched, true, "关闭 SMTC 后会话应隐藏");

		assert.equal(await ensureSilenced(cdp), true);
		const nextSong = await switchToNextSong(cdp, beforeSong);
		if (!nextSong) {
			await setStorage(cdp, STORAGE_KEYS.smtcEnabled, "true");
			return t.skip("播放列表仅一首曲目，跳过隐藏期切歌验证");
		}

		const recorder = startProbeRecord(2_500);
		await recorder.ready;
		await setStorage(cdp, STORAGE_KEYS.smtcEnabled, "true");
		const events = await recorder.done;

		const firstVisible = events.find((ev) => ev.session !== null);
		assert.ok(
			firstVisible?.session,
			`重开 SMTC 后未观测到会话出现: ${JSON.stringify(events)}`,
		);
		assert.equal(
			firstVisible.session.title,
			nextSong.songName,
			"重开首个可见快照应直接展示隐藏期切到的新歌，不得闪现旧歌或空白",
		);
		if (nextSong.ncmId > 0) {
			assert.ok(
				firstVisible.session.genres.includes(`NCM-${nextSong.ncmId}`),
				`Genres 应为 NCM-${nextSong.ncmId}，实际: ${JSON.stringify(firstVisible.session.genres)}`,
			);
		}
	});

	it("修改封面分辨率配置后切歌，GSMTC 缩略图尺寸按配置生效", async (t) => {
		if (!available || !cdp) return t.skip(skipReason);
		if (!muteReady) return t.skip(muteSkipReason);

		const beforeSong = await cdp.eval<ApiSongInfo | null>(
			"window.InfLinkApi.getCurrentSong()",
		);
		if (!beforeSong) return t.skip("当前网易云未加载任何曲目");

		await setStorage(cdp, STORAGE_KEYS.resolution, JSON.stringify("200"));
		assert.equal(await ensureSilenced(cdp), true);
		const nextSong = await switchToNextSong(cdp, beforeSong);
		if (!nextSong) return t.skip("播放列表仅一首曲目，跳过分辨率切歌验证");

		const waited = await probeWait({
			...(nextSong.ncmId > 0 ? { ncmId: nextSong.ncmId } : {}),
			title: nextSong.songName,
			hasThumbnail: true,
			timeoutMs: 6_000,
		});
		assert.equal(waited.matched, true, "切歌后应存在可读缩略图");
		const thumb = waited.snapshot.session?.thumbnail;
		assert.ok(thumb && thumb.bytes > 0);
		if (thumb.width !== null && thumb.height !== null) {
			assert.ok(
				Math.max(thumb.width, thumb.height) <= 220,
				`分辨率设为 200 后缩略图最大边应 <= 220，实际: ${thumb.width}x${thumb.height}`,
			);
		}
	});

	it("切换播放模式后前端状态更新且无后端错误", async (t) => {
		if (!available || !cdp) return t.skip(skipReason);
		if (!muteReady) return t.skip(muteSkipReason);

		for (const mode of ["Track", "List", "None"] as const) {
			await cdp.eval(
				`window.InfLinkApi.setRepeatMode(${JSON.stringify(mode)})`,
			);
			await cdp.waitFor<boolean>(
				`window.InfLinkApi.getPlayMode().repeatMode === ${JSON.stringify(mode)}`,
				{ timeoutMs: 4_000, pollMs: 100, label: `等待循环模式切换为 ${mode}` },
			);
		}

		const snap = await probeSnapshot();
		assert.ok(snap.session, "播放模式切换期间 SMTC 会话应保持可用");
		assert.deepEqual(findFatalBackendLogs(cdp), []);
	});

	it("Mock Discord IPC 校验 displayMode、custom appName 与暂停隐藏策略", async (t) => {
		if (!available || !cdp) return t.skip(skipReason);
		if (!muteReady) return t.skip(muteSkipReason);
		if (discordPipeBusy || !discordMock) {
			return t.skip("本机 discord-ipc-0 已被占用（可能正在运行真实 Discord）");
		}

		const song = await cdp.eval<ApiSongInfo | null>(
			"window.InfLinkApi.getCurrentSong()",
		);
		if (!song) return t.skip("当前网易云未加载任何曲目");

		await waitPauseFadeOut(cdp);
		assert.equal(await ensureSilenced(cdp), true);

		discordMock.clearHistory();
		await setStorage(cdp, STORAGE_KEYS.discordShowPaused, "true");
		await setStorage(
			cdp,
			STORAGE_KEYS.discordDisplayMode,
			JSON.stringify("Details"),
		);
		await setStorage(
			cdp,
			STORAGE_KEYS.discordAppNameModeType,
			JSON.stringify("Custom"),
		);
		await setStorage(
			cdp,
			STORAGE_KEYS.discordCustomAppNameText,
			JSON.stringify("InfLink E2E"),
		);
		await setStorage(cdp, STORAGE_KEYS.discordEnabled, "true");

		const setCmd = await discordMock.waitForCommand((cmd) => {
			if (cmd.cmd !== "SET_ACTIVITY" || !cmd.args?.activity) return false;
			const activity = cmd.args.activity as Record<string, unknown>;
			return (
				activity.status_display_type === 2 && activity.name === "InfLink E2E"
			);
		}, 10_000);

		const activity = setCmd.args?.activity as Record<string, unknown>;
		assert.equal(activity.details, song.songName);
		assert.equal(activity.status_display_type, 2);
		assert.equal(activity.name, "InfLink E2E");
		const assets = activity.assets as Record<string, unknown> | undefined;
		if (
			typeof assets?.large_image === "string" &&
			assets.large_image !== "ncm_icon"
		) {
			assert.ok(assets.large_image.startsWith("https://"));
			assert.ok(assets.large_image.includes("thumbnail=150y150"));
		}

		// 关闭暂停展示应发送清除帧
		discordMock.clearHistory();
		await setStorage(cdp, STORAGE_KEYS.discordShowPaused, "false");
		await discordMock.waitForCommand(
			(cmd) => cmd.cmd === "SET_ACTIVITY" && cmd.args?.activity == null,
			6_000,
		);

		await setStorage(cdp, STORAGE_KEYS.discordEnabled, "false");
	});

	it("连续两次 Page.reload 后隐藏窗口无泄漏且反向控制仍有效", async (t) => {
		if (!available || !cdp) return t.skip(skipReason);
		if (!muteReady) return t.skip(muteSkipReason);

		await setStorage(cdp, STORAGE_KEYS.smtcEnabled, "true");

		for (let round = 1; round <= 2; round++) {
			await cdp.reload();
			await cdp.waitFor<boolean>("Boolean(window.InfLinkApi)", {
				timeoutMs: 15_000,
				label: `第 ${round} 次 reload 后等待 window.InfLinkApi 就绪`,
			});
			await cdp
				.waitFor<boolean>("Boolean(window.InfLinkApi.getCurrentSong())", {
					timeoutMs: 10_000,
					label: `第 ${round} 次 reload 后等待曲目恢复`,
				})
				.catch(() => {});

			assert.equal(await ensureSilenced(cdp), true);
			const song = await cdp.eval<ApiSongInfo | null>(
				"window.InfLinkApi.getCurrentSong()",
			);

			if (!song) {
				const win = await probeWindow();
				assert.equal(
					win.count,
					0,
					`第 ${round} 次 reload 无曲目时不应存在 SMTC 窗口`,
				);
				continue;
			}

			// 后端按懒创建策略初始化隐藏窗口，需先等待元数据送达并使会话可见
			const visible = await probeWait({
				...(song.ncmId > 0 ? { ncmId: song.ncmId } : {}),
				visible: true,
				title: song.songName,
				timeoutMs: 8_000,
			});
			assert.equal(
				visible.matched,
				true,
				`第 ${round} 次 reload 后 SMTC 会话应恢复当前曲目`,
			);

			const win = await probeWindow();
			assert.equal(
				win.count,
				1,
				`第 ${round} 次 reload 后应仅存在 1 个 SMTC 窗口，实际: ${JSON.stringify(win)}`,
			);

			// 验证反向控制回调在 reload 后重新绑定可用
			const playRes = await probeCmd("play");
			assert.equal(
				playRes.accepted,
				true,
				`第 ${round} 次 reload 后 TryPlay 应成功`,
			);
			await cdp.waitFor<boolean>(
				`window.InfLinkApi.getPlaybackStatus() === "Playing"`,
				{ timeoutMs: 5_000, label: `第 ${round} 次 reload 后等待进入 Playing` },
			);
			const pauseRes = await probeCmd("pause");
			assert.equal(
				pauseRes.accepted,
				true,
				`第 ${round} 次 reload 后 TryPause 应成功`,
			);
			await cdp.waitFor<boolean>(
				`window.InfLinkApi.getPlaybackStatus() === "Paused"`,
				{ timeoutMs: 5_000, label: `第 ${round} 次 reload 后等待进入 Paused` },
			);
		}

		assert.deepEqual(
			findFatalBackendLogs(cdp),
			[],
			`reload 生命周期内不应出现致命后端日志`,
		);
		const relevantExceptions = cdp
			.getExceptionDetails()
			.filter(
				(entry) =>
					!(
						entry.text === "Uncaught (in promise)" &&
						entry.description === "TypeError: Failed to fetch" &&
						entry.url.startsWith("orpheus://orpheus/")
					),
			);
		assert.deepEqual(
			relevantExceptions,
			[],
			`reload 生命周期内不应出现未捕获页面异常: ${JSON.stringify(relevantExceptions)}`,
		);
	});
});
