/**
 * 真机 E2E 套件共用的 CDP / 静音 / 状态恢复辅助函数。
 */

import { type CdpClient, listTargets } from "../lib/cdp.ts";

export interface ApiSongInfo {
	songName: string;
	authorName: string;
	albumName: string;
	ncmId: number;
	duration?: number;
}

export interface ApiVolumeInfo {
	volume: number;
	isMuted: boolean;
}

export interface ApiPlayMode {
	isShuffling: boolean;
	repeatMode: "None" | "Track" | "List" | "AI";
}

export const STORAGE_KEYS = {
	smtcEnabled: "inflink-rs.smtc-enabled",
	discordEnabled: "inflink-rs.discord_enabled",
	discordShowPaused: "inflink-rs.discord_show_paused",
	discordDisplayMode: "inflink-rs.discord_display_mode",
	discordAppNameModeType: "inflink-rs.discord_app_name_mode_type",
	discordCustomAppNameText: "inflink-rs.discord_custom_app_name_text",
	resolution: "inflink-rs.resolution_setting",
	backendLogLevel: "inflink-rs.backendLogLevel",
} as const;

export const FADE_OUT_WAIT_MS = 1_200;

/** 检查指定 CDP 端口是否可达。 */
export async function isCdpReachable(port: number): Promise<boolean> {
	try {
		await listTargets(port);
		return true;
	} catch {
		return false;
	}
}

/** 设置或移除页面 `localStorage` 键。 */
export function setStorage(
	client: CdpClient,
	key: string,
	value: string | null,
): Promise<void> {
	const expr =
		value === null
			? `localStorage.removeItem(${JSON.stringify(key)})`
			: `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)})`;
	return client.eval<void>(expr);
}

/** 尝试将网易云设为静音并确认生效；失败时返回 false。 */
export async function ensureMuted(client: CdpClient): Promise<boolean> {
	const current = await client.eval<ApiVolumeInfo>(
		"window.InfLinkApi.getVolume()",
	);
	if (current.isMuted) {
		return true;
	}

	await client.eval("window.InfLinkApi.toggleMute()");
	try {
		await client.waitFor<boolean>(
			"window.InfLinkApi.getVolume().isMuted === true",
			{ timeoutMs: 3_000, pollMs: 100, label: "等待网易云进入静音状态" },
		);
		return true;
	} catch {
		return false;
	}
}

/** 将音量归零并确保处于静音状态（避免 `setVolume` 隐式取消静音导致出声）。 */
export async function ensureSilenced(client: CdpClient): Promise<boolean> {
	if (!(await ensureMuted(client))) {
		return false;
	}
	await client.eval("window.InfLinkApi.setVolume(0)");
	try {
		await client.waitFor<boolean>(
			"window.InfLinkApi.getVolume().volume === 0",
			{ timeoutMs: 3_000, pollMs: 100, label: "等待音量归零" },
		);
	} catch {
		return false;
	}
	return ensureMuted(client);
}

/** 暂停并等待网易云淡出窗口结束，避免恢复非零音量时漏出尾音。 */
export async function waitPauseFadeOut(client: CdpClient): Promise<void> {
	await client.eval("window.InfLinkApi.pause()");
	await client
		.waitFor<boolean>(`window.InfLinkApi.getPlaybackStatus() === "Paused"`, {
			timeoutMs: 5_000,
			pollMs: 100,
			label: "等待前端进入 Paused",
		})
		.catch(() => {});
	await new Promise((resolve) => setTimeout(resolve, FADE_OUT_WAIT_MS));
}

/** 触发 `next()` 并等待曲目变化；列表仅有一首歌时返回 `null`。 */
export async function switchToNextSong(
	client: CdpClient,
	beforeSong: ApiSongInfo,
	timeoutMs = 8_000,
): Promise<ApiSongInfo | null> {
	await client.eval("window.InfLinkApi.next()");
	try {
		return await client.waitFor<ApiSongInfo | null>(
			`(() => {
				const cur = window.InfLinkApi.getCurrentSong();
				if (!cur) return null;
				const changed = cur.ncmId !== ${beforeSong.ncmId} || cur.songName !== ${JSON.stringify(beforeSong.songName)};
				return changed ? cur : null;
			})()`,
			{ timeoutMs, pollMs: 150, label: "等待下一首切换完成" },
		);
	} catch {
		return null;
	}
}

/** 采集前端控制台中的致命后端错误日志。 */
export function findFatalBackendLogs(client: CdpClient) {
	return client
		.getConsoleLogs()
		.filter(
			(entry) =>
				entry.text.includes("lock poisoned") ||
				entry.text.includes("FFI call panicked") ||
				entry.text.includes("后端执行命令"),
		);
}
