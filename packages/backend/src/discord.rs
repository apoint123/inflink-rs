use std::{
    sync::{
        LazyLock,
        Mutex,
        mpsc::{
            self,
            Receiver,
            Sender,
        },
    },
    thread,
    time::{
        Duration,
        Instant,
        SystemTime,
        UNIX_EPOCH,
    },
};

use discord_rich_presence::{
    DiscordIpc,
    DiscordIpcClient,
    activity::{
        Activity,
        ActivityType,
        Assets,
        Button,
        StatusDisplayType,
        Timestamps,
    },
};
use tracing::{
    debug,
    info,
    warn,
};

use crate::model::{
    DiscordAppNameMode,
    DiscordConfigPayload,
    DiscordDisplayMode,
    MetadataPayload,
    PlayStatePayload,
    PlaybackStatus,
    SharedMetadata,
    TimelinePayload,
};

const APP_ID: &str = "1427186361827594375";
const NCM_ICON_ASSET_KEY: &str = "ncm_icon";

// Discord 校验文本字段基于 JS 的 string.length（UTF-16 码元，范围 2~128），超出范围会导致整条
// Activity 被拒绝
const FIELD_MIN_CHARS: usize = 2;
const FIELD_MAX_UTF16_UNITS: usize = 128;

// 主要用来应对跳转进度的更新
const TIMESTAMP_UPDATE_THRESHOLD_MS: u64 = 100;
const RECONNECT_COOLDOWN: Duration = Duration::from_secs(5);

fn clip_field(text: &str) -> String {
    let utf16_len: usize = text.chars().map(char::len_utf16).sum();
    if utf16_len <= FIELD_MAX_UTF16_UNITS {
        return text.to_string();
    }

    let limit = FIELD_MAX_UTF16_UNITS - '\u{2026}'.len_utf16();
    let mut used = 0;
    let mut clipped = String::new();
    for ch in text.chars() {
        let len = ch.len_utf16();
        if used + len > limit {
            break;
        }
        clipped.push(ch);
        used += len;
    }
    clipped.push('\u{2026}');
    clipped
}

fn fit_field(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut fitted = clip_field(trimmed);
    if fitted.chars().count() < FIELD_MIN_CHARS {
        fitted.push('\u{200B}');
    }
    Some(fitted)
}

fn fit_optional_field(text: &str) -> Option<String> {
    let trimmed = text.trim();
    (trimmed.chars().count() >= FIELD_MIN_CHARS).then(|| clip_field(trimmed))
}

enum RpcMessage {
    Metadata(SharedMetadata),
    PlayState(PlayStatePayload),
    Timeline(TimelinePayload),
    Enable,
    Disable,
    Config(DiscordConfigPayload),
}

static SENDER: LazyLock<Mutex<Option<Sender<RpcMessage>>>> = LazyLock::new(|| Mutex::new(None));

#[derive(Debug, Clone, PartialEq)]
struct ActivityData {
    metadata: SharedMetadata,
    status: PlaybackStatus,
    current_time: f64,
    cached_cover_url: String,
    cached_song_url: String,
    cached_app_name: Option<String>,
    cached_details: Option<String>,
    cached_state: Option<String>,
    cached_album: Option<String>,
}

impl ActivityData {
    fn from_metadata(metadata: SharedMetadata, mode: &DiscordAppNameMode) -> Self {
        let cached_cover_url =
            Self::process_cover_url(metadata.cover.as_ref().and_then(|c| c.url.as_deref()));
        let cached_song_url = Self::process_song_url(metadata.ncm_id);
        let cached_app_name = Self::compute_app_name(mode, &metadata);
        let cached_details = fit_field(&metadata.song_name);
        let cached_state = fit_field(&metadata.author_name);
        let cached_album = fit_optional_field(&metadata.album_name);

        Self {
            metadata,
            status: PlaybackStatus::Paused,
            current_time: 0.0,
            cached_cover_url,
            cached_song_url,
            cached_app_name,
            cached_details,
            cached_state,
            cached_album,
        }
    }

    fn is_same_track(a: &MetadataPayload, b: &MetadataPayload) -> bool {
        match (a.ncm_id.filter(|&id| id > 0), b.ncm_id.filter(|&id| id > 0)) {
            (Some(id_a), Some(id_b)) => id_a == id_b,
            _ => {
                a.song_name == b.song_name
                    && a.author_name == b.author_name
                    && a.album_name == b.album_name
            }
        }
    }

    fn update_metadata(&mut self, metadata: SharedMetadata, mode: &DiscordAppNameMode) {
        let same_track = Self::is_same_track(&self.metadata, &metadata);
        self.cached_cover_url =
            Self::process_cover_url(metadata.cover.as_ref().and_then(|c| c.url.as_deref()));
        self.cached_song_url = Self::process_song_url(metadata.ncm_id);
        self.cached_app_name = Self::compute_app_name(mode, &metadata);
        self.cached_details = fit_field(&metadata.song_name);
        self.cached_state = fit_field(&metadata.author_name);
        self.cached_album = fit_optional_field(&metadata.album_name);
        self.metadata = metadata;
        if !same_track {
            self.current_time = 0.0;
        }
    }

    fn compute_app_name(mode: &DiscordAppNameMode, metadata: &MetadataPayload) -> Option<String> {
        let raw = match mode {
            DiscordAppNameMode::Default => return None,
            DiscordAppNameMode::Song => &metadata.song_name,
            DiscordAppNameMode::Artist => &metadata.author_name,
            DiscordAppNameMode::Album => &metadata.album_name,
            DiscordAppNameMode::Custom(text) => text,
        };
        fit_optional_field(raw)
    }

    fn process_cover_url(original_url: Option<&str>) -> String {
        original_url.map_or_else(
            || NCM_ICON_ASSET_KEY.to_string(),
            |url| {
                let url = url.replace("http://", "https://");
                let base_url = url.split('?').next().unwrap_or(&url);
                format!("{base_url}?imageView&enlarge=1&type=jpeg&quality=90&thumbnail=150y150")
            },
        )
    }

    fn process_song_url(ncm_id: Option<u64>) -> String {
        ncm_id.filter(|&id| id > 0).map_or_else(
            || "https://music.163.com/".to_string(),
            |id| format!("https://music.163.com/song?id={id}"),
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SentState {
    Dirty,
    Cleared,
    PausedCard(Option<i64>),
    PlayingCard(Option<i64>),
}

enum UpdateAction<'a> {
    Skip,
    Clear,
    Set {
        activity: Box<Activity<'a>>,
        next_state: SentState,
    },
}

#[derive(Debug)]
struct RpcWorker {
    client: Option<DiscordIpcClient>,
    data: Option<ActivityData>,
    is_enabled: bool,
    next_connect_at: Option<Instant>,
    sent_state: SentState,
    show_when_paused: bool,
    display_mode: DiscordDisplayMode,
    app_name_mode: DiscordAppNameMode,
}

impl Default for RpcWorker {
    fn default() -> Self {
        Self {
            client: None,
            data: None,
            is_enabled: false,
            next_connect_at: None,
            sent_state: SentState::Dirty,
            show_when_paused: false,
            display_mode: DiscordDisplayMode::Name,
            app_name_mode: DiscordAppNameMode::Default,
        }
    }
}

impl RpcWorker {
    fn handle_message(&mut self, msg: RpcMessage) {
        match msg {
            RpcMessage::Enable => {
                info!("启用 Discord RPC");
                self.is_enabled = true;
                self.next_connect_at = None;
            }
            RpcMessage::Disable => {
                info!("禁用 Discord RPC");
                self.is_enabled = false;
                self.disconnect();
            }
            RpcMessage::Config(payload) => {
                info!(
                    show_when_paused = ?payload.show_when_paused,
                    display_mode = ?payload.display_mode,
                    app_name_mode = ?payload.app_name_mode,
                    "更新 Discord 配置",
                );
                self.show_when_paused = payload.show_when_paused;
                self.app_name_mode = payload.app_name_mode;

                if let Some(mode) = payload.display_mode {
                    self.display_mode = mode;
                }

                if let Some(data) = &mut self.data {
                    data.cached_app_name =
                        ActivityData::compute_app_name(&self.app_name_mode, &data.metadata);
                }

                self.sent_state = SentState::Dirty;
            }
            RpcMessage::Metadata(payload) => {
                let new_data = match self.data.take() {
                    Some(mut d) => {
                        d.update_metadata(payload, &self.app_name_mode);
                        d
                    }
                    None => ActivityData::from_metadata(payload, &self.app_name_mode),
                };
                self.data = Some(new_data);
                self.sent_state = SentState::Dirty;
            }
            RpcMessage::PlayState(payload) => {
                if let Some(data) = &mut self.data
                    && data.status != payload.status
                {
                    data.status = payload.status;
                    self.sent_state = SentState::Dirty;
                }
            }
            RpcMessage::Timeline(payload) => {
                if let Some(data) = &mut self.data {
                    data.current_time = payload.current_time;
                }
            }
        }
    }

    fn disconnect(&mut self) {
        if let Some(mut client) = self.client.take() {
            let _ = client.clear_activity();
            let _ = client.close();
        }
        self.sent_state = SentState::Dirty;
    }

    fn is_connect_in_cooldown(&self, now: Instant) -> bool {
        self.next_connect_at.is_some_and(|at| now < at)
    }

    fn arm_reconnect_cooldown(&mut self, now: Instant) {
        self.next_connect_at = Some(now + RECONNECT_COOLDOWN);
    }

    fn connect(&mut self) {
        let now = Instant::now();
        if self.is_connect_in_cooldown(now) {
            return;
        }

        let mut client = DiscordIpcClient::new(APP_ID);
        match client.connect() {
            Ok(()) => {
                info!("Discord IPC 已连接");
                self.client = Some(client);
                self.next_connect_at = None;
                self.sent_state = SentState::Dirty;
            }
            Err(e) => {
                info!("连接 Discord IPC 失败: {e:?}. Discord 可能未运行");
                self.arm_reconnect_cooldown(now);
            }
        }
    }

    fn sync_discord(&mut self) {
        if !self.is_enabled {
            if self.client.is_some() {
                self.disconnect();
            }
            return;
        }

        let Some(data) = &self.data else {
            if let Some(client) = &mut self.client
                && self.sent_state != SentState::Cleared
            {
                let _ = client.clear_activity();
                self.sent_state = SentState::Cleared;
            }
            return;
        };

        // 没有需要展示的内容时不主动建立新的 IPC 连接
        if self.client.is_none() && data.status == PlaybackStatus::Paused && !self.show_when_paused
        {
            return;
        }

        if self.client.is_none() {
            self.connect();
        }

        if let (Some(client), Some(data)) = (&mut self.client, &self.data) {
            let success = Self::perform_update(
                client,
                data,
                &mut self.sent_state,
                self.show_when_paused,
                &self.display_mode,
            );
            if !success {
                self.disconnect();
                self.arm_reconnect_cooldown(Instant::now());
            }
        }
    }

    fn build_assets<'a>(data: &'a ActivityData, small_text: &'a str) -> Assets<'a> {
        let mut assets = Assets::new()
            .large_image(&data.cached_cover_url)
            .small_image(NCM_ICON_ASSET_KEY)
            .small_text(small_text);
        if let Some(album) = &data.cached_album {
            assets = assets.large_text(album);
        }
        assets
    }

    fn build_base_activity<'a>(
        data: &'a ActivityData,
        display_mode: &DiscordDisplayMode,
        small_text: &'a str,
    ) -> Activity<'a> {
        let assets = Self::build_assets(data, small_text);
        let buttons = vec![Button::new("🎧 Listen", &data.cached_song_url)];

        let status_type = match display_mode {
            DiscordDisplayMode::Name => StatusDisplayType::Name,
            DiscordDisplayMode::State => StatusDisplayType::State,
            DiscordDisplayMode::Details => StatusDisplayType::Details,
        };

        let mut activity = Activity::new()
            .activity_type(ActivityType::Listening)
            .assets(assets)
            .buttons(buttons)
            .status_display_type(status_type);

        if let Some(details) = &data.cached_details {
            activity = activity.details(details);
        }
        if let Some(state) = &data.cached_state {
            activity = activity.state(state);
        }
        if let Some(name) = &data.cached_app_name {
            activity = activity.name(name);
        }

        activity
    }

    fn calc_paused_timestamps(current_time: f64, duration: f64) -> (i64, i64) {
        // 来自 https://musicpresence.app/ 的 hack，通过将
        // 开始和结束时间戳向后平移一年以实现在暂停时进度静止的效果
        const ONE_YEAR_MS: i64 = 365 * 24 * 60 * 60 * 1000;

        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;

        let current_progress_ms = current_time as i64;
        let future_start = (now_ms - current_progress_ms) + ONE_YEAR_MS;
        let future_end = future_start + (duration as i64);

        (future_start, future_end)
    }

    fn calc_playing_timestamps(current_time: f64, duration: f64) -> (i64, i64) {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;

        let duration_ms = duration as i64;
        let current_time_ms = current_time as i64;
        let remaining_ms = (duration_ms - current_time_ms).max(0);

        let end = now_ms + remaining_ms;
        let start = end - duration_ms;

        (start, end)
    }

    fn plan_update<'a>(
        data: &'a ActivityData,
        sent_state: SentState,
        show_when_paused: bool,
        display_mode: &DiscordDisplayMode,
    ) -> UpdateAction<'a> {
        match data.status {
            PlaybackStatus::Paused => {
                if !show_when_paused {
                    return if sent_state == SentState::Cleared {
                        UpdateAction::Skip
                    } else {
                        UpdateAction::Clear
                    };
                }

                let mut activity = Self::build_base_activity(data, display_mode, "Paused");
                let next_state = if let Some(duration) = data.metadata.duration
                    && duration > 0.0
                {
                    let paused_pos = data.current_time as i64;
                    if let SentState::PausedCard(Some(last_pos)) = sent_state
                        && paused_pos.abs_diff(last_pos) < TIMESTAMP_UPDATE_THRESHOLD_MS
                    {
                        return UpdateAction::Skip;
                    }

                    let (start, end) = Self::calc_paused_timestamps(data.current_time, duration);
                    debug!(future_start = start, future_end = end, "应用 hack 时间戳");
                    activity = activity.timestamps(Timestamps::new().start(start).end(end));
                    SentState::PausedCard(Some(paused_pos))
                } else {
                    if sent_state == SentState::PausedCard(None) {
                        return UpdateAction::Skip;
                    }
                    SentState::PausedCard(None)
                };

                UpdateAction::Set {
                    activity: Box::new(activity),
                    next_state,
                }
            }
            PlaybackStatus::Playing => {
                let mut activity =
                    Self::build_base_activity(data, display_mode, "NetEase CloudMusic");
                let next_state = if let Some(duration) = data.metadata.duration
                    && duration > 0.0
                {
                    let (start, end) = Self::calc_playing_timestamps(data.current_time, duration);

                    // 频繁调用 Discord RPC 接口会导致限流，所以在跳转发生时再更新时间戳
                    if let SentState::PlayingCard(Some(last_end)) = sent_state {
                        let diff = last_end.abs_diff(end);
                        if diff < TIMESTAMP_UPDATE_THRESHOLD_MS {
                            return UpdateAction::Skip;
                        }
                        debug!(
                            diff_ms = diff,
                            threshold_ms = TIMESTAMP_UPDATE_THRESHOLD_MS,
                            "进度变更超过阈值，触发更新"
                        );
                    }

                    activity = activity.timestamps(Timestamps::new().start(start).end(end));
                    SentState::PlayingCard(Some(end))
                } else {
                    if sent_state == SentState::PlayingCard(None) {
                        return UpdateAction::Skip;
                    }
                    SentState::PlayingCard(None)
                };

                UpdateAction::Set {
                    activity: Box::new(activity),
                    next_state,
                }
            }
        }
    }

    fn perform_update(
        client: &mut DiscordIpcClient,
        data: &ActivityData,
        sent_state: &mut SentState,
        show_when_paused: bool,
        display_mode: &DiscordDisplayMode,
    ) -> bool {
        match Self::plan_update(data, *sent_state, show_when_paused, display_mode) {
            UpdateAction::Skip => true,
            UpdateAction::Clear => {
                debug!("播放暂停且配置为隐藏，清除 Activity");
                if let Err(e) = client.clear_activity() {
                    warn!("清除 Discord Activity 失败: {e:?}");
                    return false;
                }
                *sent_state = SentState::Cleared;
                true
            }
            UpdateAction::Set {
                activity,
                next_state,
            } => {
                debug!(
                    song = %data.metadata.song_name,
                    state = ?data.status,
                    "更新 Discord Activity"
                );

                if let Err(e) = client.set_activity(*activity) {
                    warn!("设置 Discord Activity 失败: {e:?}, 尝试重连");
                    return false;
                }

                *sent_state = next_state;
                true
            }
        }
    }
}

impl Drop for RpcWorker {
    fn drop(&mut self) {
        if let Some(mut client) = self.client.take() {
            let _ = client.clear_activity();
            let _ = client.close();
        }
    }
}

fn background_loop(rx: &Receiver<RpcMessage>) {
    let mut worker = RpcWorker::default();

    loop {
        match rx.recv_timeout(Duration::from_secs(1)) {
            Ok(msg) => {
                worker.handle_message(msg);
                worker.sync_discord();
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if worker.client.is_none() {
                    worker.sync_discord();
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
}

pub fn init() {
    let (tx, rx) = mpsc::channel();
    if let Ok(mut guard) = SENDER.lock() {
        *guard = Some(tx);
    }
    thread::spawn(move || {
        background_loop(&rx);
    });
}

fn send(msg: RpcMessage) {
    if let Ok(guard) = SENDER.lock()
        && let Some(tx) = guard.as_ref()
        && let Err(e) = tx.send(msg)
    {
        warn!("向 Discord RPC 线程发送消息失败: {e}");
    }
}

pub fn enable() {
    send(RpcMessage::Enable);
}
pub fn disable() {
    send(RpcMessage::Disable);
}
pub fn update_config(payload: DiscordConfigPayload) {
    send(RpcMessage::Config(payload));
}
pub fn update_metadata(payload: SharedMetadata) {
    send(RpcMessage::Metadata(payload));
}
pub fn update_play_state(payload: PlayStatePayload) {
    send(RpcMessage::PlayState(payload));
}
pub fn update_timeline(payload: TimelinePayload) {
    send(RpcMessage::Timeline(payload));
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;

    fn sample_metadata() -> MetadataPayload {
        MetadataPayload {
            song_name: "Song Title".to_string(),
            author_name: "Artist Name".to_string(),
            album_name: "Album Name".to_string(),
            cover: None,
            ncm_id: Some(12345),
            duration: Some(180_000.0),
        }
    }

    #[test]
    fn song_url_ignores_missing_and_zero_ids() {
        assert_eq!(
            ActivityData::process_song_url(None),
            "https://music.163.com/"
        );
        assert_eq!(
            ActivityData::process_song_url(Some(0)),
            "https://music.163.com/"
        );
        assert_eq!(
            ActivityData::process_song_url(Some(12345)),
            "https://music.163.com/song?id=12345"
        );
    }

    #[test]
    fn text_fields_stay_within_discord_length_limits() {
        let mut meta = sample_metadata();
        meta.song_name = "长".repeat(200);
        meta.author_name = "V".to_string();
        meta.album_name = "A".to_string();

        let data = ActivityData::from_metadata(
            SharedMetadata(Arc::new(meta)),
            &DiscordAppNameMode::Custom("X".to_string()),
        );
        let details = data.cached_details.as_deref().unwrap();
        assert_eq!(details.encode_utf16().count(), FIELD_MAX_UTF16_UNITS);
        assert!(details.ends_with('\u{2026}'));
        assert_eq!(data.cached_state.as_deref(), Some("V\u{200B}"));
        assert_eq!(data.cached_album, None);
        assert_eq!(data.cached_app_name, None);

        let payload = serde_json::to_value(RpcWorker::build_base_activity(
            &data,
            &DiscordDisplayMode::Name,
            "NetEase CloudMusic",
        ))
        .unwrap();
        assert_eq!(payload["state"], "V\u{200B}");
        assert!(payload["assets"].get("large_text").is_none());
        assert!(payload.get("name").is_none());
    }

    #[test]
    fn text_fields_trim_before_clipping_and_count_utf16_units() {
        // 前导空白不应把有效文本挤掉，也不会导致补零宽空格后超出 128 长度
        let padded_one_char = format!("{}a", " ".repeat(127));
        assert_eq!(fit_field(&padded_one_char).as_deref(), Some("a\u{200B}"));

        let over_padded_one_char = format!("{}a", " ".repeat(128));
        assert_eq!(
            fit_field(&over_padded_one_char).as_deref(),
            Some("a\u{200B}")
        );

        let padded_optional = format!("{}ab", " ".repeat(127));
        assert_eq!(fit_optional_field(&padded_optional).as_deref(), Some("ab"));

        // 非 BMP 字符占 2 个 UTF-16 码元，127 ASCII + 1 emoji = 129 码元，必须截断
        let emoji_over = format!("{}🎵", "a".repeat(127));
        let clipped = fit_field(&emoji_over).unwrap();
        assert!(clipped.encode_utf16().count() <= FIELD_MAX_UTF16_UNITS);
        assert!(clipped.ends_with('\u{2026}'));

        let all_emoji = "🎵".repeat(70);
        let clipped_emoji = fit_field(&all_emoji).unwrap();
        assert!(clipped_emoji.encode_utf16().count() <= FIELD_MAX_UTF16_UNITS);
        assert!(clipped_emoji.ends_with('\u{2026}'));
    }

    #[test]
    fn blank_details_and_state_are_omitted() {
        let mut meta = sample_metadata();
        meta.song_name = "   ".to_string();
        meta.author_name = String::new();
        let data = ActivityData::from_metadata(
            SharedMetadata(Arc::new(meta)),
            &DiscordAppNameMode::Default,
        );
        let payload = serde_json::to_value(RpcWorker::build_base_activity(
            &data,
            &DiscordDisplayMode::Name,
            "NetEase CloudMusic",
        ))
        .unwrap();
        assert!(payload.get("details").is_none());
        assert!(payload.get("state").is_none());
    }

    #[test]
    fn same_track_metadata_update_preserves_current_time() {
        let mut meta = sample_metadata();
        meta.duration = None;
        let mut data = ActivityData::from_metadata(
            SharedMetadata(Arc::new(meta)),
            &DiscordAppNameMode::Default,
        );
        data.current_time = 90_000.0;

        let mut same_song_with_duration = sample_metadata();
        same_song_with_duration.duration = Some(180_000.0);
        data.update_metadata(
            SharedMetadata(Arc::new(same_song_with_duration)),
            &DiscordAppNameMode::Default,
        );
        assert_eq!(data.current_time, 90_000.0);

        let mut next_song = sample_metadata();
        next_song.ncm_id = Some(67890);
        next_song.song_name = "Another Song".to_string();
        data.update_metadata(
            SharedMetadata(Arc::new(next_song)),
            &DiscordAppNameMode::Default,
        );
        assert_eq!(data.current_time, 0.0);
    }

    #[test]
    fn paused_no_duration_shows_paused_text_and_dedups_timeline() {
        let mut meta = sample_metadata();
        meta.duration = None;
        let mut data = ActivityData::from_metadata(
            SharedMetadata(Arc::new(meta)),
            &DiscordAppNameMode::Default,
        );
        data.status = PlaybackStatus::Paused;

        let UpdateAction::Set {
            activity,
            next_state,
        } = RpcWorker::plan_update(&data, SentState::Dirty, true, &DiscordDisplayMode::Name)
        else {
            panic!("无时长曲目暂停展示时应生成 Set 动作");
        };
        assert_eq!(next_state, SentState::PausedCard(None));
        let payload = serde_json::to_value(activity).unwrap();
        assert_eq!(payload["assets"]["small_text"], "Paused");
        assert!(payload.get("timestamps").is_none());

        // 进度变化后无时长暂停卡片不再重复发送
        data.current_time = 5_000.0;
        assert!(matches!(
            RpcWorker::plan_update(&data, next_state, true, &DiscordDisplayMode::Name),
            UpdateAction::Skip
        ));
    }

    #[test]
    fn sent_state_dedups_no_duration_playing_and_paused_threshold() {
        let mut no_dur = sample_metadata();
        no_dur.duration = None;
        let mut data = ActivityData::from_metadata(
            SharedMetadata(Arc::new(no_dur)),
            &DiscordAppNameMode::Default,
        );
        data.status = PlaybackStatus::Playing;

        let UpdateAction::Set { next_state, .. } =
            RpcWorker::plan_update(&data, SentState::Dirty, false, &DiscordDisplayMode::Name)
        else {
            panic!("无时长曲目播放时应生成 Set 动作");
        };
        assert_eq!(next_state, SentState::PlayingCard(None));
        assert!(matches!(
            RpcWorker::plan_update(&data, next_state, false, &DiscordDisplayMode::Name),
            UpdateAction::Skip
        ));

        // 含时长暂停卡片在阈值内跳过，超出阈值或极端值不溢出且触发更新
        let mut timed = ActivityData::from_metadata(
            SharedMetadata(Arc::new(sample_metadata())),
            &DiscordAppNameMode::Default,
        );
        timed.status = PlaybackStatus::Paused;
        timed.current_time = 10_050.0;
        assert!(matches!(
            RpcWorker::plan_update(
                &timed,
                SentState::PausedCard(Some(10_000)),
                true,
                &DiscordDisplayMode::Name,
            ),
            UpdateAction::Skip
        ));
        assert!(matches!(
            RpcWorker::plan_update(
                &timed,
                SentState::PausedCard(Some(i64::MIN)),
                true,
                &DiscordDisplayMode::Name,
            ),
            UpdateAction::Set { .. }
        ));
    }

    #[test]
    fn reconnect_cooldown_blocks_until_elapsed_and_resets_on_enable() {
        let mut worker = RpcWorker::default();
        let now = Instant::now();
        assert!(!worker.is_connect_in_cooldown(now));

        worker.arm_reconnect_cooldown(now);
        assert!(worker.is_connect_in_cooldown(now + Duration::from_secs(1)));
        assert!(!worker.is_connect_in_cooldown(now + RECONNECT_COOLDOWN));

        worker.handle_message(RpcMessage::Enable);
        assert!(!worker.is_connect_in_cooldown(now + Duration::from_secs(1)));
    }

    #[test]
    fn config_and_enable_transitions_mark_dirty_and_preserve_track_metadata() {
        let mut worker = RpcWorker::default();
        let meta = SharedMetadata(Arc::new(sample_metadata()));

        worker.handle_message(RpcMessage::Metadata(meta));
        worker.sent_state = SentState::PlayingCard(Some(12_345));

        // 配置变更必须刷新 cached_app_name 并把状态重新标脏
        worker.handle_message(RpcMessage::Config(DiscordConfigPayload {
            show_when_paused: true,
            display_mode: Some(DiscordDisplayMode::Details),
            app_name_mode: DiscordAppNameMode::Artist,
        }));
        assert_eq!(worker.sent_state, SentState::Dirty);
        assert_eq!(worker.display_mode, DiscordDisplayMode::Details);
        assert_eq!(
            worker
                .data
                .as_ref()
                .and_then(|d| d.cached_app_name.as_deref()),
            Some("Artist Name")
        );

        // 播放状态未变时不应重复标脏，变化时必须标脏
        worker.sent_state = SentState::PausedCard(None);
        worker.handle_message(RpcMessage::PlayState(PlayStatePayload {
            status: PlaybackStatus::Paused,
        }));
        assert_eq!(worker.sent_state, SentState::PausedCard(None));

        worker.handle_message(RpcMessage::PlayState(PlayStatePayload {
            status: PlaybackStatus::Playing,
        }));
        assert_eq!(worker.sent_state, SentState::Dirty);

        // 禁用后重开保留当前曲目元数据并清除重连冷却
        worker.arm_reconnect_cooldown(Instant::now());
        worker.handle_message(RpcMessage::Disable);
        assert!(!worker.is_enabled);
        assert!(worker.data.is_some());

        worker.handle_message(RpcMessage::Enable);
        assert!(worker.is_enabled);
        assert!(!worker.is_connect_in_cooldown(Instant::now()));
        assert_eq!(worker.sent_state, SentState::Dirty);
        assert_eq!(
            worker.data.as_ref().map(|d| d.metadata.song_name.as_str()),
            Some("Song Title")
        );
    }
}
