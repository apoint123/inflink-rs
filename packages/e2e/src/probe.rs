//! Windows GSMTC 会话探测、事件等待、短时录制与反向控制。

use std::{
    fs::File,
    io::{
        self,
        BufWriter,
        Write,
    },
    sync::mpsc,
    time::{
        Duration,
        Instant,
    },
};

use anyhow::{
    Context,
    Result,
};
use serde::Serialize;
use windows::{
    Foundation::{
        TimeSpan,
        TypedEventHandler,
    },
    Media::{
        Control::{
            GlobalSystemMediaTransportControlsSession,
            GlobalSystemMediaTransportControlsSessionManager,
            GlobalSystemMediaTransportControlsSessionMediaProperties,
            GlobalSystemMediaTransportControlsSessionPlaybackControls,
            GlobalSystemMediaTransportControlsSessionPlaybackInfo,
            GlobalSystemMediaTransportControlsSessionPlaybackStatus,
            GlobalSystemMediaTransportControlsSessionTimelineProperties,
        },
        MediaPlaybackAutoRepeatMode,
    },
    Storage::Streams::{
        Buffer,
        IRandomAccessStreamReference,
        InputStreamOptions,
    },
    core::Ref,
};

use crate::cli::{
    ControlAction,
    ControlArgs,
    RecordArgs,
    RepeatArg,
    SessionFilter,
    WaitArgs,
};

const HNS_PER_MILLISECOND: f64 = 10_000.0;
const THUMBNAIL_READ_LIMIT: u32 = 16 * 1024 * 1024;
const DEFAULT_APP_HINTS: [&str; 3] = ["cloudmusic", "netease", "orpheus"];

/// 缩略图元信息。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ThumbnailInfo {
    pub bytes: usize,
    pub format: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub read_error: Option<String>,
}

/// 可用媒体控制按钮快照。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[expect(
    clippy::struct_excessive_bools,
    reason = "直接映射 Windows GSMTC PlaybackControls 的 8 个布尔状态位供 JSON 输出"
)]
pub struct ControlsSnapshot {
    pub play: bool,
    pub pause: bool,
    pub stop: bool,
    pub next: bool,
    pub previous: bool,
    pub playback_position: bool,
    pub shuffle: bool,
    pub repeat: bool,
}

/// 播放状态快照。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackSnapshot {
    pub status: String,
    pub is_shuffle_active: Option<bool>,
    pub auto_repeat_mode: Option<String>,
    pub controls: ControlsSnapshot,
}

/// 播放时间线快照（毫秒）。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[expect(
    clippy::struct_field_names,
    reason = "字段直接序列化为 JSON，保留 ms 单位后缀以明确语义"
)]
pub struct TimelineSnapshot {
    pub start_ms: f64,
    pub end_ms: f64,
    pub min_seek_ms: f64,
    pub max_seek_ms: f64,
    pub position_ms: f64,
}

/// 单个 GSMTC 会话的完整快照。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub source_app: String,
    pub title: String,
    pub artist: String,
    pub album_title: String,
    pub genres: Vec<String>,
    pub thumbnail: Option<ThumbnailInfo>,
    pub playback: PlaybackSnapshot,
    pub timeline: TimelineSnapshot,
}

/// 所有活跃会话的简表条目。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub source_app: String,
    pub title: String,
    pub status: String,
    pub genres: Vec<String>,
}

/// `snapshot` 命令输出结构。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotOutput {
    pub session: Option<SessionSnapshot>,
    pub sessions: Vec<SessionSummary>,
}

/// `wait` 命令输出结构。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitOutput {
    pub matched: bool,
    pub elapsed_ms: u64,
    pub snapshot: SnapshotOutput,
}

/// `cmd` 命令输出结构。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlOutput {
    pub action: String,
    pub accepted: bool,
    pub source_app: Option<String>,
    pub snapshot: SnapshotOutput,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecordLine<'a> {
    event: &'a str,
    elapsed_ms: u64,
    session: Option<&'a SessionSnapshot>,
    session_count: usize,
}

/// 获取系统 GSMTC 会话管理器。
fn request_manager() -> Result<GlobalSystemMediaTransportControlsSessionManager> {
    GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
        .context("请求 GSMTC SessionManager 失败")?
        .join()
        .context("等待 GSMTC SessionManager 失败")
}

/// 执行单次快照采集。
pub fn snapshot(filter: &SessionFilter) -> Result<SnapshotOutput> {
    let manager = request_manager()?;
    Ok(capture_snapshot(&manager, filter))
}

/// 监听事件并在条件满足或超时时退出。
pub fn wait(args: &WaitArgs) -> Result<WaitOutput> {
    let manager = request_manager()?;
    let start = Instant::now();
    let deadline = start + Duration::from_millis(args.timeout_ms);

    let initial = capture_snapshot(&manager, &args.filter);
    if matches_wait(&initial, args) {
        return Ok(WaitOutput {
            matched: true,
            elapsed_ms: start.elapsed().as_millis() as u64,
            snapshot: initial,
        });
    }

    let (tx, rx) = mpsc::channel::<()>();
    let _watcher = SessionWatcher::attach(&manager, &args.filter, &tx)?;

    loop {
        let now = Instant::now();
        if now >= deadline {
            let last = capture_snapshot(&manager, &args.filter);
            let matched = matches_wait(&last, args);
            return Ok(WaitOutput {
                matched,
                elapsed_ms: start.elapsed().as_millis() as u64,
                snapshot: last,
            });
        }

        let wait_for = (deadline - now).min(Duration::from_millis(args.poll_ms));
        let _ = rx.recv_timeout(wait_for);

        let current = capture_snapshot(&manager, &args.filter);
        if matches_wait(&current, args) {
            return Ok(WaitOutput {
                matched: true,
                elapsed_ms: start.elapsed().as_millis() as u64,
                snapshot: current,
            });
        }
    }
}

/// 在有限时间窗口内录制会话变更事件流为 JSONL。
pub fn record(args: &RecordArgs) -> Result<()> {
    let manager = request_manager()?;
    let start = Instant::now();
    let deadline = start + Duration::from_millis(args.duration_ms);

    let mut writer: Box<dyn Write> = match args.out_path.as_deref() {
        Some(path) => Box::new(BufWriter::new(
            File::create(path).with_context(|| format!("创建输出文件失败: {path}"))?,
        )),
        None => Box::new(BufWriter::new(io::stdout().lock())),
    };

    let (tx, rx) = mpsc::channel::<()>();
    let mut watcher = SessionWatcher::attach(&manager, &args.filter, &tx)?;

    let mut last = capture_snapshot(&manager, &args.filter);
    write_record_line(
        &mut writer,
        "ready",
        0,
        last.session.as_ref(),
        last.sessions.len(),
    )?;

    loop {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let wait_for = (deadline - now).min(Duration::from_millis(args.poll_ms));
        let _ = rx.recv_timeout(wait_for);

        watcher.rebind_if_needed(&manager, &args.filter, &tx);

        let current = capture_snapshot(&manager, &args.filter);
        if let Some(event_name) = diff_event_name(last.session.as_ref(), current.session.as_ref()) {
            write_record_line(
                &mut writer,
                event_name,
                start.elapsed().as_millis() as u64,
                current.session.as_ref(),
                current.sessions.len(),
            )?;
            last = current;
        } else if last.sessions.len() != current.sessions.len() {
            write_record_line(
                &mut writer,
                "sessionsChanged",
                start.elapsed().as_millis() as u64,
                current.session.as_ref(),
                current.sessions.len(),
            )?;
            last = current;
        }
    }

    write_record_line(
        &mut writer,
        "done",
        start.elapsed().as_millis() as u64,
        last.session.as_ref(),
        last.sessions.len(),
    )?;
    Ok(())
}

/// 向匹配会话下发一次控制指令。
pub fn command(args: &ControlArgs) -> Result<ControlOutput> {
    let manager = request_manager()?;
    let action_name = action_label(&args.action);

    let Some(target) = find_matching_session(&manager, &args.filter) else {
        return Ok(ControlOutput {
            action: action_name,
            accepted: false,
            source_app: None,
            snapshot: capture_snapshot(&manager, &args.filter),
        });
    };

    let source_app = target
        .SourceAppUserModelId()
        .map(|s| s.to_string_lossy())
        .ok();

    let accepted = match args.action {
        ControlAction::Play => target
            .TryPlayAsync()
            .context("调用 TryPlayAsync 失败")?
            .join()
            .context("等待 TryPlayAsync 失败")?,
        ControlAction::Pause => target
            .TryPauseAsync()
            .context("调用 TryPauseAsync 失败")?
            .join()
            .context("等待 TryPauseAsync 失败")?,
        ControlAction::Stop => target
            .TryStopAsync()
            .context("调用 TryStopAsync 失败")?
            .join()
            .context("等待 TryStopAsync 失败")?,
        ControlAction::Next => target
            .TrySkipNextAsync()
            .context("调用 TrySkipNextAsync 失败")?
            .join()
            .context("等待 TrySkipNextAsync 失败")?,
        ControlAction::Prev => target
            .TrySkipPreviousAsync()
            .context("调用 TrySkipPreviousAsync 失败")?
            .join()
            .context("等待 TrySkipPreviousAsync 失败")?,
        ControlAction::Seek { position_ms } => {
            let ticks = (position_ms * HNS_PER_MILLISECOND) as i64;
            target
                .TryChangePlaybackPositionAsync(ticks)
                .context("调用 TryChangePlaybackPositionAsync 失败")?
                .join()
                .context("等待 TryChangePlaybackPositionAsync 失败")?
        }
        ControlAction::Shuffle { enabled } => target
            .TryChangeShuffleActiveAsync(enabled)
            .context("调用 TryChangeShuffleActiveAsync 失败")?
            .join()
            .context("等待 TryChangeShuffleActiveAsync 失败")?,
        ControlAction::Repeat { mode } => {
            let win_mode = match mode {
                RepeatArg::None => MediaPlaybackAutoRepeatMode::None,
                RepeatArg::Track => MediaPlaybackAutoRepeatMode::Track,
                RepeatArg::List => MediaPlaybackAutoRepeatMode::List,
            };
            target
                .TryChangeAutoRepeatModeAsync(win_mode)
                .context("调用 TryChangeAutoRepeatModeAsync 失败")?
                .join()
                .context("等待 TryChangeAutoRepeatModeAsync 失败")?
        }
    };

    Ok(ControlOutput {
        action: action_name,
        accepted,
        source_app,
        snapshot: capture_snapshot(&manager, &args.filter),
    })
}

fn action_label(action: &ControlAction) -> String {
    match action {
        ControlAction::Play => "play".to_owned(),
        ControlAction::Pause => "pause".to_owned(),
        ControlAction::Stop => "stop".to_owned(),
        ControlAction::Next => "next".to_owned(),
        ControlAction::Prev => "prev".to_owned(),
        ControlAction::Seek { .. } => "seek".to_owned(),
        ControlAction::Shuffle { .. } => "shuffle".to_owned(),
        ControlAction::Repeat { .. } => "repeat".to_owned(),
    }
}

fn write_record_line(
    writer: &mut impl Write,
    event: &str,
    elapsed_ms: u64,
    session: Option<&SessionSnapshot>,
    session_count: usize,
) -> Result<()> {
    let line = RecordLine {
        event,
        elapsed_ms,
        session,
        session_count,
    };
    serde_json::to_writer(&mut *writer, &line)?;
    writer.write_all(b"\n")?;
    writer.flush()?;
    Ok(())
}

fn diff_event_name(
    prev: Option<&SessionSnapshot>,
    next: Option<&SessionSnapshot>,
) -> Option<&'static str> {
    match (prev, next) {
        (None, None) => None,
        (None, Some(_)) => Some("appeared"),
        (Some(_), None) => Some("disappeared"),
        (Some(a), Some(b)) => {
            if a.title != b.title
                || a.artist != b.artist
                || a.album_title != b.album_title
                || a.genres != b.genres
                || a.thumbnail != b.thumbnail
            {
                Some("mediaChanged")
            } else if a.playback != b.playback {
                Some("playbackChanged")
            } else if a.timeline != b.timeline {
                Some("timelineChanged")
            } else {
                None
            }
        }
    }
}

struct SessionWatcher<'a> {
    manager: &'a GlobalSystemMediaTransportControlsSessionManager,
    sessions_token: i64,
    bound: Option<(String, GlobalSystemMediaTransportControlsSession, [i64; 3])>,
}

impl<'a> SessionWatcher<'a> {
    fn attach(
        manager: &'a GlobalSystemMediaTransportControlsSessionManager,
        filter: &SessionFilter,
        tx: &mpsc::Sender<()>,
    ) -> Result<Self> {
        let tx_sessions = tx.clone();
        let handler = TypedEventHandler::new(move |_, _| {
            let _ = tx_sessions.send(());
            Ok(())
        });
        let sessions_token = manager
            .SessionsChanged(&handler)
            .context("注册 SessionsChanged 失败")?;

        let mut watcher = Self {
            manager,
            sessions_token,
            bound: None,
        };
        watcher.rebind_if_needed(manager, filter, tx);
        Ok(watcher)
    }

    fn rebind_if_needed(
        &mut self,
        manager: &GlobalSystemMediaTransportControlsSessionManager,
        filter: &SessionFilter,
        tx: &mpsc::Sender<()>,
    ) {
        let candidate = find_matching_session(manager, filter);
        let candidate_id = candidate
            .as_ref()
            .and_then(|s| s.SourceAppUserModelId().ok())
            .map(|s| s.to_string_lossy());

        let current_id = self.bound.as_ref().map(|(id, _, _)| id.as_str());
        if current_id == candidate_id.as_deref() {
            return;
        }

        self.clear_session_handlers();

        if let (Some(session), Some(id)) = (candidate, candidate_id)
            && let Some(tokens) = attach_session_handlers(&session, tx)
        {
            self.bound = Some((id, session, tokens));
        }
    }

    fn clear_session_handlers(&mut self) {
        if let Some((_, session, [media, playback, timeline])) = self.bound.take() {
            let _ = session.RemoveMediaPropertiesChanged(media);
            let _ = session.RemovePlaybackInfoChanged(playback);
            let _ = session.RemoveTimelinePropertiesChanged(timeline);
        }
    }
}

impl Drop for SessionWatcher<'_> {
    fn drop(&mut self) {
        self.clear_session_handlers();
        let _ = self.manager.RemoveSessionsChanged(self.sessions_token);
    }
}

fn attach_session_handlers(
    session: &GlobalSystemMediaTransportControlsSession,
    tx: &mpsc::Sender<()>,
) -> Option<[i64; 3]> {
    let tx_media = tx.clone();
    let media_handler = TypedEventHandler::new(
        move |_: Ref<GlobalSystemMediaTransportControlsSession>, _| {
            let _ = tx_media.send(());
            Ok(())
        },
    );
    let media_token = session.MediaPropertiesChanged(&media_handler).ok()?;

    let tx_playback = tx.clone();
    let playback_handler = TypedEventHandler::new(
        move |_: Ref<GlobalSystemMediaTransportControlsSession>, _| {
            let _ = tx_playback.send(());
            Ok(())
        },
    );
    let Ok(playback_token) = session.PlaybackInfoChanged(&playback_handler) else {
        let _ = session.RemoveMediaPropertiesChanged(media_token);
        return None;
    };

    let tx_timeline = tx.clone();
    let timeline_handler = TypedEventHandler::new(
        move |_: Ref<GlobalSystemMediaTransportControlsSession>, _| {
            let _ = tx_timeline.send(());
            Ok(())
        },
    );
    let Ok(timeline_token) = session.TimelinePropertiesChanged(&timeline_handler) else {
        let _ = session.RemoveMediaPropertiesChanged(media_token);
        let _ = session.RemovePlaybackInfoChanged(playback_token);
        return None;
    };

    Some([media_token, playback_token, timeline_token])
}

fn capture_snapshot(
    manager: &GlobalSystemMediaTransportControlsSessionManager,
    filter: &SessionFilter,
) -> SnapshotOutput {
    let Ok(sessions) = manager.GetSessions() else {
        return SnapshotOutput {
            session: None,
            sessions: Vec::new(),
        };
    };

    let mut summaries = Vec::new();
    let mut best_match: Option<(u8, SessionSnapshot)> = None;

    for session in sessions {
        let Some(snap) = read_session_snapshot(&session) else {
            continue;
        };
        summaries.push(SessionSummary {
            source_app: snap.source_app.clone(),
            title: snap.title.clone(),
            status: snap.playback.status.clone(),
            genres: snap.genres.clone(),
        });

        if let Some(priority) = match_priority(&snap, filter) {
            let replace = best_match
                .as_ref()
                .is_none_or(|(best_prio, _)| priority < *best_prio);
            if replace {
                best_match = Some((priority, snap));
            }
        }
    }

    SnapshotOutput {
        session: best_match.map(|(_, snap)| snap),
        sessions: summaries,
    }
}

fn find_matching_session(
    manager: &GlobalSystemMediaTransportControlsSessionManager,
    filter: &SessionFilter,
) -> Option<GlobalSystemMediaTransportControlsSession> {
    let sessions = manager.GetSessions().ok()?;
    let mut best: Option<(u8, GlobalSystemMediaTransportControlsSession)> = None;

    for session in sessions {
        let Some(snap) = read_session_snapshot(&session) else {
            continue;
        };
        if let Some(priority) = match_priority(&snap, filter) {
            let replace = best
                .as_ref()
                .is_none_or(|(best_prio, _)| priority < *best_prio);
            if replace {
                best = Some((priority, session));
            }
        }
    }

    best.map(|(_, session)| session)
}

const fn has_explicit_filter(filter: &SessionFilter) -> bool {
    filter.ncm_id.is_some() || filter.source_app.is_some() || filter.title_contains.is_some()
}

fn match_priority(snap: &SessionSnapshot, filter: &SessionFilter) -> Option<u8> {
    if has_explicit_filter(filter) {
        if let Some(ncm_id) = filter.ncm_id.as_deref() {
            let expected = format!("NCM-{ncm_id}");
            if !snap.genres.iter().any(|g| g == &expected) {
                return None;
            }
        }
        if let Some(app_substr) = filter.source_app.as_deref()
            && !contains_ignore_case(&snap.source_app, app_substr)
        {
            return None;
        }
        if let Some(title_substr) = filter.title_contains.as_deref()
            && !contains_ignore_case(&snap.title, title_substr)
        {
            return None;
        }
        return Some(0);
    }

    if snap.genres.iter().any(|g| g.starts_with("NCM-")) {
        return Some(0);
    }
    if DEFAULT_APP_HINTS
        .iter()
        .any(|hint| contains_ignore_case(&snap.source_app, hint))
    {
        return Some(1);
    }
    None
}

fn contains_ignore_case(haystack: &str, needle: &str) -> bool {
    haystack.to_lowercase().contains(&needle.to_lowercase())
}

fn read_session_snapshot(
    session: &GlobalSystemMediaTransportControlsSession,
) -> Option<SessionSnapshot> {
    let source_app = session.SourceAppUserModelId().ok()?.to_string_lossy();
    let media: GlobalSystemMediaTransportControlsSessionMediaProperties =
        session.TryGetMediaPropertiesAsync().ok()?.join().ok()?;
    let playback: GlobalSystemMediaTransportControlsSessionPlaybackInfo =
        session.GetPlaybackInfo().ok()?;
    let timeline: GlobalSystemMediaTransportControlsSessionTimelineProperties =
        session.GetTimelineProperties().ok()?;

    let title = media.Title().map_or_default(|s| s.to_string_lossy());
    let artist = media.Artist().map_or_default(|s| s.to_string_lossy());
    let album_title = media.AlbumTitle().map_or_default(|s| s.to_string_lossy());

    let genres = media
        .Genres()
        .ok()
        .map_or_default(|list| list.into_iter().map(|g| g.to_string_lossy()).collect());

    let thumbnail = media
        .Thumbnail()
        .ok()
        .map(|thumb| read_thumbnail_info(&thumb));

    let status = playback
        .PlaybackStatus()
        .map_or("Unknown", format_playback_status)
        .to_owned();
    let is_shuffle_active = playback.IsShuffleActive().ok().and_then(|v| v.Value().ok());
    let auto_repeat_mode = playback
        .AutoRepeatMode()
        .ok()
        .and_then(|v| v.Value().ok())
        .map(|m| format_repeat_mode(m).to_owned());

    let controls = playback
        .Controls()
        .ok()
        .map_or_else(empty_controls, |c| read_controls(&c));

    Some(SessionSnapshot {
        source_app,
        title,
        artist,
        album_title,
        genres,
        thumbnail,
        playback: PlaybackSnapshot {
            status,
            is_shuffle_active,
            auto_repeat_mode,
            controls,
        },
        timeline: TimelineSnapshot {
            start_ms: ticks_to_ms(timeline.StartTime().unwrap_or_default()),
            end_ms: ticks_to_ms(timeline.EndTime().unwrap_or_default()),
            min_seek_ms: ticks_to_ms(timeline.MinSeekTime().unwrap_or_default()),
            max_seek_ms: ticks_to_ms(timeline.MaxSeekTime().unwrap_or_default()),
            position_ms: ticks_to_ms(timeline.Position().unwrap_or_default()),
        },
    })
}

fn read_controls(
    controls: &GlobalSystemMediaTransportControlsSessionPlaybackControls,
) -> ControlsSnapshot {
    ControlsSnapshot {
        play: controls.IsPlayEnabled().unwrap_or(false),
        pause: controls.IsPauseEnabled().unwrap_or(false),
        stop: controls.IsStopEnabled().unwrap_or(false),
        next: controls.IsNextEnabled().unwrap_or(false),
        previous: controls.IsPreviousEnabled().unwrap_or(false),
        playback_position: controls.IsPlaybackPositionEnabled().unwrap_or(false),
        shuffle: controls.IsShuffleEnabled().unwrap_or(false),
        repeat: controls.IsRepeatEnabled().unwrap_or(false),
    }
}

const fn empty_controls() -> ControlsSnapshot {
    ControlsSnapshot {
        play: false,
        pause: false,
        stop: false,
        next: false,
        previous: false,
        playback_position: false,
        shuffle: false,
        repeat: false,
    }
}

fn ticks_to_ms(span: TimeSpan) -> f64 {
    (span.duration as f64) / HNS_PER_MILLISECOND
}

const fn format_playback_status(
    status: GlobalSystemMediaTransportControlsSessionPlaybackStatus,
) -> &'static str {
    match status {
        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Closed => "Closed",
        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Opened => "Opened",
        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Changing => "Changing",
        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Stopped => "Stopped",
        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing => "Playing",
        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Paused => "Paused",
        _ => "Unknown",
    }
}

const fn format_repeat_mode(mode: MediaPlaybackAutoRepeatMode) -> &'static str {
    match mode {
        MediaPlaybackAutoRepeatMode::None => "None",
        MediaPlaybackAutoRepeatMode::Track => "Track",
        MediaPlaybackAutoRepeatMode::List => "List",
        _ => "Unknown",
    }
}

fn read_thumbnail_info(thumb: &IRandomAccessStreamReference) -> ThumbnailInfo {
    let result: windows::core::Result<Vec<u8>> = (|| {
        let stream = thumb.OpenReadAsync()?.join()?;
        let size = stream.Size()?;
        let to_read = size.min(u64::from(THUMBNAIL_READ_LIMIT)) as u32;
        if to_read == 0 {
            return Ok(Vec::new());
        }
        let buffer = Buffer::Create(to_read)?;
        let out = stream
            .ReadAsync(&buffer, to_read, InputStreamOptions::None)?
            .join()?;
        let len = out.Length()? as usize;
        let reader = windows::Storage::Streams::DataReader::FromBuffer(&out)?;
        let mut bytes = vec![0_u8; len];
        reader.ReadBytes(&mut bytes)?;
        Ok(bytes)
    })();

    match result {
        Ok(bytes) => {
            let (format, width, height) = inspect_image_header(&bytes);
            ThumbnailInfo {
                bytes: bytes.len(),
                format: format.map(str::to_owned),
                width,
                height,
                read_error: None,
            }
        }
        Err(e) => ThumbnailInfo {
            bytes: 0,
            format: None,
            width: None,
            height: None,
            read_error: Some(e.to_string()),
        },
    }
}

/// 从常见图片文件头（PNG / JPEG）解析格式与像素尺寸。
pub fn inspect_image_header(bytes: &[u8]) -> (Option<&'static str>, Option<u32>, Option<u32>) {
    // PNG: 8-byte signature + IHDR chunk (length, "IHDR", width u32 BE, height u32 BE)
    if bytes.len() >= 24 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" && &bytes[12..16] == b"IHDR" {
        let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        return (Some("png"), Some(width), Some(height));
    }

    // JPEG: SOI (FF D8) + scanning for SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15
    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        let mut idx = 2;
        while idx + 3 < bytes.len() {
            if bytes[idx] != 0xFF {
                idx += 1;
                continue;
            }
            let marker = bytes[idx + 1];
            idx += 2;
            if marker == 0xD8 || marker == 0xD9 || (0xD0..=0xD7).contains(&marker) || marker == 0x01
            {
                continue;
            }
            if idx + 2 > bytes.len() {
                break;
            }
            let seg_len = usize::from(u16::from_be_bytes([bytes[idx], bytes[idx + 1]]));
            if seg_len < 2 || idx + seg_len > bytes.len() {
                break;
            }
            let is_sof = matches!(
                marker,
                0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
            );
            if is_sof && seg_len >= 7 {
                let height = u32::from(u16::from_be_bytes([bytes[idx + 3], bytes[idx + 4]]));
                let width = u32::from(u16::from_be_bytes([bytes[idx + 5], bytes[idx + 6]]));
                return (Some("jpeg"), Some(width), Some(height));
            }
            idx += seg_len;
        }
        return (Some("jpeg"), None, None);
    }

    (None, None, None)
}

fn matches_wait(snapshot: &SnapshotOutput, args: &WaitArgs) -> bool {
    if let Some(expected_visible) = args.visible {
        if snapshot.session.is_some() != expected_visible {
            return false;
        }
        if !expected_visible {
            return true;
        }
    }

    let Some(session) = snapshot.session.as_ref() else {
        return false;
    };

    if let Some(title) = args.title.as_deref()
        && session.title != title
    {
        return false;
    }
    if let Some(substr) = args.title_contains.as_deref()
        && !contains_ignore_case(&session.title, substr)
    {
        return false;
    }
    if let Some(genre) = args.genre.as_deref()
        && !session.genres.iter().any(|g| g == genre)
    {
        return false;
    }
    if let Some(status) = args.status.as_deref()
        && !session.playback.status.eq_ignore_ascii_case(status)
    {
        return false;
    }
    if let Some(expect_thumb) = args.has_thumbnail {
        let has_thumb = session
            .thumbnail
            .as_ref()
            .is_some_and(|t| t.bytes > 0 && t.read_error.is_none());
        if has_thumb != expect_thumb {
            return false;
        }
    }
    if let Some(shuffle) = args.shuffle
        && session.playback.is_shuffle_active != Some(shuffle)
    {
        return false;
    }
    if let Some(repeat) = args.repeat.as_deref() {
        let matches = session
            .playback
            .auto_repeat_mode
            .as_deref()
            .is_some_and(|actual| actual.eq_ignore_ascii_case(repeat));
        if !matches {
            return false;
        }
    }
    if let Some(min_pos) = args.min_position_ms
        && session.timeline.position_ms < min_pos
    {
        return false;
    }
    if let Some(max_pos) = args.max_position_ms
        && session.timeline.position_ms > max_pos
    {
        return false;
    }

    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_png_header_dimensions() {
        let mut png = Vec::new();
        png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        png.extend_from_slice(&13_u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&500_u32.to_be_bytes());
        png.extend_from_slice(&300_u32.to_be_bytes());
        let (fmt, w, h) = inspect_image_header(&png);
        assert_eq!((fmt, w, h), (Some("png"), Some(500), Some(300)));
    }

    #[test]
    fn parses_jpeg_sof0_dimensions() {
        let jpeg = [
            0xFF, 0xD8, // SOI
            0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00, // APP0 dummy
            0xFF, 0xC0, 0x00, 0x0B, 0x08, // SOF0 header
            0x01, 0xF4, // height 500
            0x02, 0x58, // width 600
            0x03, 0x01, 0x11, 0x00,
        ];
        let (fmt, w, h) = inspect_image_header(&jpeg);
        assert_eq!((fmt, w, h), (Some("jpeg"), Some(600), Some(500)));
    }
}
