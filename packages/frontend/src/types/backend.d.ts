import type { RepeatMode } from "./api";

export type ControlMessage =
	| { type: "Play" }
	| { type: "Pause" }
	| { type: "Stop" }
	| { type: "NextSong" }
	| { type: "PreviousSong" }
	| { type: "Seek"; position_ms: number }
	| { type: "ToggleShuffle" }
	| { type: "ToggleRepeat" }
	| { type: "SetRepeat"; mode: RepeatMode }
	| { type: "SetVolume"; level: number }
	| { type: "ToggleMute" };

export type DiscordDisplayMode = "Name" | "State" | "Details";

export interface DiscordConfigPayload {
	showWhenPaused: boolean;
	displayMode: DiscordDisplayMode;
	appNameMode: DiscordAppNameMode;
}

export type DiscordAppNameMode =
	| { type: "Default" }
	| { type: "Song" }
	| { type: "Artist" }
	| { type: "Album" }
	| { type: "Custom"; value: string };
