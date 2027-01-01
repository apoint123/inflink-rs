use std::{
    fmt,
    ops::Deref,
    sync::Arc,
};

use crate::proto;

#[derive(Debug, Clone, PartialEq)]
pub struct SharedMetadata(pub Arc<MetadataPayload>);

impl Deref for SharedMetadata {
    type Target = MetadataPayload;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl AsRef<MetadataPayload> for SharedMetadata {
    fn as_ref(&self) -> &MetadataPayload {
        &self.0
    }
}

#[derive(Debug, PartialEq)]
pub enum AppMessage {
    UpdateMetadata(MetadataUpdate),

    UpdatePlayState(PlayStatePayload),
    UpdateTimeline(TimelinePayload),
    UpdatePlayMode(PlayModePayload),

    EnableSmtc,
    DisableSmtc,

    EnableDiscord,
    DisableDiscord,
    DiscordConfig(DiscordConfigPayload),

    /// 内部关闭信号，仅由 `dispatcher::shutdown` 发送
    Shutdown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoverPayload {
    /// 封面地址，在未携带或无法解码封面字节时作为回退来源
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MetadataPayload {
    pub song_name: String,
    pub author_name: String,
    pub album_name: String,
    pub cover: Option<CoverPayload>,
    pub ncm_id: Option<u64>,
    pub duration: Option<f64>,
}

/// 一次元数据更新命令，包含元数据字段与可选的封面原始字节。
#[derive(Clone, PartialEq)]
pub struct MetadataUpdate {
    pub payload: MetadataPayload,
    pub cover_bytes: Option<Vec<u8>>,
}

impl fmt::Debug for MetadataUpdate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MetadataUpdate")
            .field("payload", &self.payload)
            .field("cover_bytes", &self.cover_bytes.as_ref().map(Vec::len))
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaybackStatus {
    Playing,
    Paused,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RepeatMode {
    None,
    Track,
    List,
    AI,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlayStatePayload {
    pub status: PlaybackStatus,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TimelinePayload {
    pub current_time: f64,
    pub total_time: f64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlayModePayload {
    pub is_shuffling: bool,
    pub repeat_mode: RepeatMode,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscordConfigPayload {
    pub show_when_paused: bool,
    pub display_mode: Option<DiscordDisplayMode>,
    pub app_name_mode: DiscordAppNameMode,
}

#[derive(Default, Debug, Clone, PartialEq, Eq)]
pub enum DiscordAppNameMode {
    #[default]
    Default,
    Song,
    Artist,
    Album,
    Custom(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiscordDisplayMode {
    Name,    // Listening to Spotify
    State,   // Listening to Rick Astley
    Details, // Listening to Never Gonna Give You Up
}

impl From<proto::PlaybackStatus> for PlaybackStatus {
    fn from(status: proto::PlaybackStatus) -> Self {
        match status {
            proto::PlaybackStatus::Paused => Self::Paused,
            proto::PlaybackStatus::Playing => Self::Playing,
        }
    }
}

impl From<proto::RepeatMode> for RepeatMode {
    fn from(mode: proto::RepeatMode) -> Self {
        match mode {
            proto::RepeatMode::None => Self::None,
            proto::RepeatMode::Track => Self::Track,
            proto::RepeatMode::List => Self::List,
            proto::RepeatMode::Ai => Self::AI,
        }
    }
}

impl From<proto::DiscordDisplayMode> for DiscordDisplayMode {
    fn from(mode: proto::DiscordDisplayMode) -> Self {
        match mode {
            proto::DiscordDisplayMode::Name => Self::Name,
            proto::DiscordDisplayMode::State => Self::State,
            proto::DiscordDisplayMode::Details => Self::Details,
        }
    }
}

impl From<proto::DiscordAppNameMode> for DiscordAppNameMode {
    fn from(mode: proto::DiscordAppNameMode) -> Self {
        use proto::discord_app_name_mode::Mode;

        match mode.mode {
            Some(Mode::DefaultName(_)) | None => Self::Default,
            Some(Mode::Song(_)) => Self::Song,
            Some(Mode::Artist(_)) => Self::Artist,
            Some(Mode::Album(_)) => Self::Album,
            Some(Mode::Custom(text)) => Self::Custom(text),
        }
    }
}

impl From<proto::UpdateMetadata> for MetadataUpdate {
    fn from(msg: proto::UpdateMetadata) -> Self {
        let cover = msg.cover_url.map(|url| CoverPayload { url: Some(url) });
        let cover_bytes = (!msg.cover_bytes.is_empty()).then_some(msg.cover_bytes);

        Self {
            payload: MetadataPayload {
                song_name: msg.song_name,
                author_name: msg.author_name,
                album_name: msg.album_name,
                cover,
                ncm_id: msg.ncm_id,
                duration: msg.duration,
            },
            cover_bytes,
        }
    }
}

impl TryFrom<proto::AppMessage> for AppMessage {
    type Error = String;

    fn try_from(msg: proto::AppMessage) -> Result<Self, Self::Error> {
        use proto::app_message::Command;

        let command = msg
            .command
            .ok_or_else(|| "AppMessage 缺少 command".to_owned())?;

        match command {
            Command::UpdateMetadata(update) => Ok(Self::UpdateMetadata(update.into())),
            Command::UpdatePlayState(state) => {
                let status = proto::PlaybackStatus::try_from(state.status)
                    .map_err(|_| format!("未知的 PlaybackStatus: {}", state.status))?;
                Ok(Self::UpdatePlayState(PlayStatePayload {
                    status: status.into(),
                }))
            }
            Command::UpdateTimeline(timeline) => Ok(Self::UpdateTimeline(TimelinePayload {
                current_time: timeline.current_time,
                total_time: timeline.total_time,
            })),
            Command::UpdatePlayMode(mode) => {
                let repeat_mode = proto::RepeatMode::try_from(mode.repeat_mode)
                    .map_err(|_| format!("未知的 RepeatMode: {}", mode.repeat_mode))?;
                Ok(Self::UpdatePlayMode(PlayModePayload {
                    is_shuffling: mode.is_shuffling,
                    repeat_mode: repeat_mode.into(),
                }))
            }
            Command::EnableSmtc(_) => Ok(Self::EnableSmtc),
            Command::DisableSmtc(_) => Ok(Self::DisableSmtc),
            Command::EnableDiscord(_) => Ok(Self::EnableDiscord),
            Command::DisableDiscord(_) => Ok(Self::DisableDiscord),
            Command::DiscordConfig(cfg) => {
                let display_mode = cfg
                    .display_mode
                    .map(|raw| {
                        proto::DiscordDisplayMode::try_from(raw)
                            .map(DiscordDisplayMode::from)
                            .map_err(|_| format!("未知的 DiscordDisplayMode: {raw}"))
                    })
                    .transpose()?;
                let app_name_mode = cfg
                    .app_name_mode
                    .map_or(DiscordAppNameMode::Default, DiscordAppNameMode::from);
                Ok(Self::DiscordConfig(DiscordConfigPayload {
                    show_when_paused: cfg.show_when_paused,
                    display_mode,
                    app_name_mode,
                }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use prost::Message;

    use super::*;

    fn round_trip_command(command: proto::app_message::Command) -> Result<AppMessage, String> {
        let encoded = proto::AppMessage {
            command: Some(command),
        }
        .encode_to_vec();
        let decoded = proto::AppMessage::decode(encoded.as_slice())
            .map_err(|e| format!("decode failed: {e}"))?;
        AppMessage::try_from(decoded)
    }

    #[test]
    fn app_message_missing_command_is_rejected() {
        let decoded = proto::AppMessage::decode(&[][..]).unwrap();
        assert!(AppMessage::try_from(decoded).is_err());
    }

    #[test]
    fn update_metadata_round_trips_with_cover_bytes_and_optional_fields() {
        let png_bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        let msg = round_trip_command(proto::app_message::Command::UpdateMetadata(
            proto::UpdateMetadata {
                song_name: "Song".to_owned(),
                author_name: "Artist".to_owned(),
                album_name: "Album".to_owned(),
                cover_url: Some("https://example.com/cover.jpg".to_owned()),
                ncm_id: Some(42),
                duration: Some(123_456.5),
                cover_bytes: png_bytes.clone(),
            },
        ))
        .unwrap();

        assert_eq!(
            msg,
            AppMessage::UpdateMetadata(MetadataUpdate {
                payload: MetadataPayload {
                    song_name: "Song".to_owned(),
                    author_name: "Artist".to_owned(),
                    album_name: "Album".to_owned(),
                    cover: Some(CoverPayload {
                        url: Some("https://example.com/cover.jpg".to_owned()),
                    }),
                    ncm_id: Some(42),
                    duration: Some(123_456.5),
                },
                cover_bytes: Some(png_bytes),
            })
        );
    }

    #[test]
    fn update_metadata_treats_empty_cover_bytes_and_absent_optionals_as_none() {
        let msg = round_trip_command(proto::app_message::Command::UpdateMetadata(
            proto::UpdateMetadata {
                song_name: "Minimal".to_owned(),
                author_name: String::new(),
                album_name: String::new(),
                cover_url: None,
                ncm_id: None,
                duration: None,
                cover_bytes: Vec::new(),
            },
        ))
        .unwrap();

        assert_eq!(
            msg,
            AppMessage::UpdateMetadata(MetadataUpdate {
                payload: MetadataPayload {
                    song_name: "Minimal".to_owned(),
                    author_name: String::new(),
                    album_name: String::new(),
                    cover: None,
                    ncm_id: None,
                    duration: None,
                },
                cover_bytes: None,
            })
        );
    }

    #[test]
    fn control_commands_round_trip() {
        assert_eq!(
            round_trip_command(proto::app_message::Command::UpdatePlayState(
                proto::UpdatePlayState {
                    status: proto::PlaybackStatus::Playing as i32,
                },
            ))
            .unwrap(),
            AppMessage::UpdatePlayState(PlayStatePayload {
                status: PlaybackStatus::Playing,
            })
        );
        assert_eq!(
            round_trip_command(proto::app_message::Command::UpdatePlayState(
                proto::UpdatePlayState {
                    status: proto::PlaybackStatus::Paused as i32,
                },
            ))
            .unwrap(),
            AppMessage::UpdatePlayState(PlayStatePayload {
                status: PlaybackStatus::Paused,
            })
        );

        assert_eq!(
            round_trip_command(proto::app_message::Command::UpdateTimeline(
                proto::UpdateTimeline {
                    current_time: 12_345.0,
                    total_time: 240_000.0,
                },
            ))
            .unwrap(),
            AppMessage::UpdateTimeline(TimelinePayload {
                current_time: 12_345.0,
                total_time: 240_000.0,
            })
        );

        for (raw, expected) in [
            (proto::RepeatMode::None, RepeatMode::None),
            (proto::RepeatMode::Track, RepeatMode::Track),
            (proto::RepeatMode::List, RepeatMode::List),
            (proto::RepeatMode::Ai, RepeatMode::AI),
        ] {
            assert_eq!(
                round_trip_command(proto::app_message::Command::UpdatePlayMode(
                    proto::UpdatePlayMode {
                        is_shuffling: true,
                        repeat_mode: raw as i32,
                    },
                ))
                .unwrap(),
                AppMessage::UpdatePlayMode(PlayModePayload {
                    is_shuffling: true,
                    repeat_mode: expected,
                })
            );
        }

        assert_eq!(
            round_trip_command(proto::app_message::Command::EnableSmtc(proto::Empty {})).unwrap(),
            AppMessage::EnableSmtc
        );
        assert_eq!(
            round_trip_command(proto::app_message::Command::DisableSmtc(proto::Empty {})).unwrap(),
            AppMessage::DisableSmtc
        );
        assert_eq!(
            round_trip_command(proto::app_message::Command::EnableDiscord(proto::Empty {}))
                .unwrap(),
            AppMessage::EnableDiscord
        );
        assert_eq!(
            round_trip_command(proto::app_message::Command::DisableDiscord(proto::Empty {}))
                .unwrap(),
            AppMessage::DisableDiscord
        );
    }

    #[test]
    fn discord_config_round_trips_all_modes() {
        use proto::discord_app_name_mode::Mode;

        let display_cases = [
            (None, None),
            (
                Some(proto::DiscordDisplayMode::Name as i32),
                Some(DiscordDisplayMode::Name),
            ),
            (
                Some(proto::DiscordDisplayMode::State as i32),
                Some(DiscordDisplayMode::State),
            ),
            (
                Some(proto::DiscordDisplayMode::Details as i32),
                Some(DiscordDisplayMode::Details),
            ),
        ];
        let app_name_cases = [
            (None, DiscordAppNameMode::Default),
            (
                Some(proto::DiscordAppNameMode {
                    mode: Some(Mode::DefaultName(proto::Empty {})),
                }),
                DiscordAppNameMode::Default,
            ),
            (
                Some(proto::DiscordAppNameMode {
                    mode: Some(Mode::Song(proto::Empty {})),
                }),
                DiscordAppNameMode::Song,
            ),
            (
                Some(proto::DiscordAppNameMode {
                    mode: Some(Mode::Artist(proto::Empty {})),
                }),
                DiscordAppNameMode::Artist,
            ),
            (
                Some(proto::DiscordAppNameMode {
                    mode: Some(Mode::Album(proto::Empty {})),
                }),
                DiscordAppNameMode::Album,
            ),
            (
                Some(proto::DiscordAppNameMode {
                    mode: Some(Mode::Custom("Custom Player".to_owned())),
                }),
                DiscordAppNameMode::Custom("Custom Player".to_owned()),
            ),
        ];

        for (raw_display, expected_display) in display_cases {
            for (raw_app_name, expected_app_name) in &app_name_cases {
                let msg = round_trip_command(proto::app_message::Command::DiscordConfig(
                    proto::DiscordConfig {
                        show_when_paused: true,
                        display_mode: raw_display,
                        app_name_mode: raw_app_name.clone(),
                    },
                ))
                .unwrap();

                assert_eq!(
                    msg,
                    AppMessage::DiscordConfig(DiscordConfigPayload {
                        show_when_paused: true,
                        display_mode: expected_display.clone(),
                        app_name_mode: expected_app_name.clone(),
                    })
                );
            }
        }
    }

    #[test]
    fn invalid_enum_values_are_rejected() {
        assert!(
            round_trip_command(proto::app_message::Command::UpdatePlayState(
                proto::UpdatePlayState { status: 99 },
            ))
            .is_err()
        );
        assert!(
            round_trip_command(proto::app_message::Command::UpdatePlayMode(
                proto::UpdatePlayMode {
                    is_shuffling: false,
                    repeat_mode: 99,
                },
            ))
            .is_err()
        );
        assert!(
            round_trip_command(proto::app_message::Command::DiscordConfig(
                proto::DiscordConfig {
                    show_when_paused: false,
                    display_mode: Some(99),
                    app_name_mode: None,
                },
            ))
            .is_err()
        );
    }
}
