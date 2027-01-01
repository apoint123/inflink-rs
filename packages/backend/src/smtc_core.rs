use std::sync::{
    LazyLock,
    Mutex,
};

use anyhow::Result;
use cef_safe::{
    CefResult,
    CefV8Context,
    CefV8Value,
    ExternalArrayBuffer,
    renderer_post_task_in_v8_ctx,
};
use prost::Message;
use tracing::{
    debug,
    error,
    info,
    instrument,
    warn,
};
use windows::{
    Foundation::{
        TimeSpan,
        TypedEventHandler,
        Uri,
    },
    Media::{
        AutoRepeatModeChangeRequestedEventArgs,
        MediaPlaybackAutoRepeatMode,
        MediaPlaybackStatus,
        MediaPlaybackType,
        PlaybackPositionChangeRequestedEventArgs,
        ShuffleEnabledChangeRequestedEventArgs,
        SystemMediaTransportControls,
        SystemMediaTransportControlsButton,
        SystemMediaTransportControlsButtonPressedEventArgs,
        SystemMediaTransportControlsTimelineProperties,
    },
    Storage::Streams::{
        DataWriter,
        InMemoryRandomAccessStream,
        RandomAccessStreamReference,
    },
    core::{
        HSTRING,
        Ref,
    },
};

use crate::{
    model::{
        CoverPayload,
        MetadataPayload,
        PlaybackStatus,
        RepeatMode,
    },
    proto,
    smtc_window::SmtcWindowHost,
};

const HNS_PER_MILLISECOND: f64 = 10_000.0;

static GLOBAL_CALLBACK: LazyLock<Mutex<Option<SmtcCallback>>> = LazyLock::new(|| Mutex::new(None));

struct SmtcCallback {
    v8_context: CefV8Context,
    v8_function: CefV8Value,
}

#[allow(
    clippy::non_send_fields_in_send_ty,
    reason = "已确保使用 renderer_post_task_in_v8_ctx 在正确的线程上执行对这些对象的操作"
)]
unsafe impl Send for SmtcCallback {}

#[derive(Debug)]
struct SmtcHandlerTokens {
    button_pressed: i64,
    shuffle_changed: i64,
    repeat_changed: i64,
    seek_requested: i64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum SmtcEvent {
    Play,
    Pause,
    Stop,
    NextSong,
    PreviousSong,
    ToggleShuffle,
    ToggleRepeat,
    Seek { position_ms: f64 },
}

fn encode_smtc_event(event: SmtcEvent) -> Vec<u8> {
    use proto::smtc_event::Event;

    let proto_event = match event {
        SmtcEvent::Play => Event::Play(proto::Empty {}),
        SmtcEvent::Pause => Event::Pause(proto::Empty {}),
        SmtcEvent::Stop => Event::Stop(proto::Empty {}),
        SmtcEvent::NextSong => Event::NextSong(proto::Empty {}),
        SmtcEvent::PreviousSong => Event::PreviousSong(proto::Empty {}),
        SmtcEvent::ToggleShuffle => Event::ToggleShuffle(proto::Empty {}),
        SmtcEvent::ToggleRepeat => Event::ToggleRepeat(proto::Empty {}),
        SmtcEvent::Seek { position_ms } => Event::SeekPositionMs(position_ms),
    };

    proto::SmtcEvent {
        event: Some(proto_event),
    }
    .encode_to_vec()
}

#[derive(Debug)]
pub struct SmtcContext {
    smtc: SystemMediaTransportControls,
    /// 承载会话的隐藏窗口
    ///
    /// 必须声明在 `smtc` 之后: 字段按声明顺序析构, 这样会话窗口会在 SMTC 之后才销毁,
    /// 否则会话里会留下一个已经失效的 HWND。除了 `Drop` 之外不会读它。
    #[allow(dead_code, reason = "只依赖它的 Drop 来收尾会话窗口")]
    window_host: SmtcWindowHost,
    tokens: SmtcHandlerTokens,
}

impl SmtcContext {
    const fn smtc(&self) -> &SystemMediaTransportControls {
        &self.smtc
    }

    fn remove_handlers(&self) -> Result<()> {
        let smtc = self.smtc();
        smtc.RemoveButtonPressed(self.tokens.button_pressed)?;
        smtc.RemoveShuffleEnabledChangeRequested(self.tokens.shuffle_changed)?;
        smtc.RemoveAutoRepeatModeChangeRequested(self.tokens.repeat_changed)?;
        smtc.RemovePlaybackPositionChangeRequested(self.tokens.seek_requested)?;
        Ok(())
    }
}

impl Drop for SmtcContext {
    fn drop(&mut self) {
        if let Err(e) = self.remove_handlers() {
            warn!("销毁 SmtcContext 时移除处理器失败: {e:?}");
        }

        let _ = self.smtc.SetIsEnabled(false);
    }
}

pub fn register_event_callback(v8_function: CefV8Value) {
    let callback_result: CefResult<SmtcCallback> = (|| {
        let v8_context = CefV8Context::current()?;
        Ok(SmtcCallback {
            v8_context,
            v8_function,
        })
    })();

    match GLOBAL_CALLBACK.lock() {
        Ok(mut guard) => match callback_result {
            Ok(cb) => {
                *guard = Some(cb);
                debug!("SMTC 事件回调已成功注册");
            }
            Err(e) => error!("创建回调对象失败: {e:?}"),
        },
        Err(e) => error!("注册回调时锁中毒: {e:?}"),
    }
}

#[instrument]
pub fn unregister_event_callback() {
    match GLOBAL_CALLBACK.lock() {
        Ok(mut guard) => {
            *guard = None;
        }
        Err(e) => {
            warn!("清理 SMTC 回调时锁中毒");
            let mut guard = e.into_inner();
            *guard = None;
        }
    }
}

#[instrument]
fn dispatch_event(event: SmtcEvent) {
    debug!(?event, "分发 SMTC 事件");

    let event_bytes = encode_smtc_event(event);

    let maybe_v8_ctx = if let Ok(guard) = GLOBAL_CALLBACK.lock() {
        guard.as_ref().map(|cb| cb.v8_context.clone())
    } else {
        error!("SMTC 事件回调锁毒化");
        return;
    };

    if let Some(v8_ctx) = maybe_v8_ctx {
        let post_result = renderer_post_task_in_v8_ctx(v8_ctx, move || {
            let Ok(guard) = GLOBAL_CALLBACK.lock() else {
                error!("SMTC 事件回调锁在任务中毒化");
                return;
            };

            if let Some(cb) = guard.as_ref() {
                if !cb.v8_context.is_valid() || !cb.v8_function.is_valid() {
                    warn!("试图派发 SMTC 事件，但 V8 上下文或回调函数已失效");
                    return;
                }

                match ExternalArrayBuffer::from_bytes(event_bytes) {
                    Ok(transfer) => {
                        let callback_result = cb
                            .v8_function
                            .execute_function(None, vec![transfer.as_v8_value().clone()]);
                        let outcome = transfer.close();
                        if !outcome.neutered {
                            warn!("SMTC 事件 ArrayBuffer 冻结失败, 泄漏缓冲区以避免悬垂指针");
                        }
                        if let Err(e) = callback_result {
                            error!("JS 回调函数执行失败: {e:?}");
                        }
                    }
                    Err(e) => {
                        error!("创建 SMTC 事件 ArrayBuffer 失败: {e:?}");
                    }
                }
            } else {
                warn!("回调任务执行时，回调函数已不存在");
            }
        });

        if post_result.is_err() {
            error!("向渲染线程发送任务失败");
        }
    } else {
        warn!("无法分发 SMTC 事件，因为没有注册回调函数");
    }
}

#[instrument]
pub fn initialize() -> Result<SmtcContext> {
    // 细节见 smtc_window 模块文档: 窗口与消息泵必须同线程, 且不能在 dispatcher 线程上建。
    let (window_host, smtc) = SmtcWindowHost::spawn()?;

    smtc.SetIsEnabled(false)?;
    smtc.SetIsPlayEnabled(true)?;
    smtc.SetIsPauseEnabled(true)?;
    smtc.SetIsStopEnabled(true)?;
    smtc.SetIsNextEnabled(true)?;
    smtc.SetIsPreviousEnabled(true)?;
    debug!("已启用各个 SMTC 控制能力");

    let handler = TypedEventHandler::new(
        move |_sender: Ref<SystemMediaTransportControls>,
              args: Ref<SystemMediaTransportControlsButtonPressedEventArgs>|
              -> windows::core::Result<()> {
            if let Some(args) = args.as_ref() {
                let button = args.Button()?;
                debug!(?button, "SMTC 按钮被按下");
                let event = match button {
                    SystemMediaTransportControlsButton::Play => SmtcEvent::Play,
                    SystemMediaTransportControlsButton::Pause => SmtcEvent::Pause,
                    SystemMediaTransportControlsButton::Stop => SmtcEvent::Stop,
                    SystemMediaTransportControlsButton::Next => SmtcEvent::NextSong,
                    SystemMediaTransportControlsButton::Previous => SmtcEvent::PreviousSong,
                    _ => return Ok(()),
                };
                dispatch_event(event);
            }
            Ok(())
        },
    );
    let button_pressed = smtc.ButtonPressed(&handler)?;

    let shuffle_handler = TypedEventHandler::new(
        move |_: Ref<SystemMediaTransportControls>,
              _: Ref<ShuffleEnabledChangeRequestedEventArgs>| {
            debug!("SMTC 请求切换随机播放模式");
            dispatch_event(SmtcEvent::ToggleShuffle);
            Ok(())
        },
    );
    let shuffle_changed = smtc.ShuffleEnabledChangeRequested(&shuffle_handler)?;

    let repeat_handler = TypedEventHandler::new(
        move |_: Ref<SystemMediaTransportControls>,
              _: Ref<AutoRepeatModeChangeRequestedEventArgs>| {
            debug!("SMTC 请求切换重复播放模式");
            dispatch_event(SmtcEvent::ToggleRepeat);
            Ok(())
        },
    );
    let repeat_changed = smtc.AutoRepeatModeChangeRequested(&repeat_handler)?;

    let seek_handler = TypedEventHandler::new(
        move |_: Ref<SystemMediaTransportControls>,
              args: Ref<PlaybackPositionChangeRequestedEventArgs>|
              -> windows::core::Result<()> {
            if let Some(args) = args.as_ref() {
                let position = args.RequestedPlaybackPosition()?;
                let position_ms = (position.duration as f64) / HNS_PER_MILLISECOND;
                debug!(position_ms, "SMTC 请求跳转播放位置");
                dispatch_event(SmtcEvent::Seek { position_ms });
            }
            Ok(())
        },
    );
    let seek_requested = smtc.PlaybackPositionChangeRequested(&seek_handler)?;

    debug!("SMTC 事件处理器已全部附加");

    let context = SmtcContext {
        smtc,
        window_host,
        tokens: SmtcHandlerTokens {
            button_pressed,
            shuffle_changed,
            repeat_changed,
            seek_requested,
        },
    };

    debug!("SMTC 已初始化");
    Ok(context)
}

#[instrument]
pub fn update_play_state(ctx: &SmtcContext, status: PlaybackStatus) -> Result<()> {
    let win_status = match status {
        PlaybackStatus::Playing => MediaPlaybackStatus::Playing,
        PlaybackStatus::Paused => MediaPlaybackStatus::Paused,
    };

    ctx.smtc().SetPlaybackStatus(win_status)?;
    debug!(?status, "SMTC 播放状态已更新");
    Ok(())
}

#[instrument]
pub fn update_timeline(ctx: &SmtcContext, current_ms: f64, total_ms: f64) -> Result<()> {
    let props = SystemMediaTransportControlsTimelineProperties::new()?;
    props.SetStartTime(TimeSpan { duration: 0 })?;
    props.SetMinSeekTime(TimeSpan { duration: 0 })?;
    props.SetPosition(TimeSpan {
        duration: (current_ms * HNS_PER_MILLISECOND) as i64,
    })?;
    props.SetMaxSeekTime(TimeSpan {
        duration: (total_ms * HNS_PER_MILLISECOND) as i64,
    })?;
    props.SetEndTime(TimeSpan {
        duration: (total_ms * HNS_PER_MILLISECOND) as i64,
    })?;

    ctx.smtc().UpdateTimelineProperties(&props)?;
    Ok(())
}

#[instrument]
pub fn update_play_mode(
    ctx: &SmtcContext,
    is_shuffling: bool,
    repeat_mode: &RepeatMode,
) -> Result<()> {
    let smtc = ctx.smtc();
    smtc.SetShuffleEnabled(is_shuffling)?;

    let repeat_mode_win = match repeat_mode {
        RepeatMode::Track => MediaPlaybackAutoRepeatMode::Track,
        RepeatMode::List => MediaPlaybackAutoRepeatMode::List,
        RepeatMode::None | RepeatMode::AI => MediaPlaybackAutoRepeatMode::None,
    };
    smtc.SetAutoRepeatMode(repeat_mode_win)?;
    Ok(())
}

/// 创建封面的流引用
///
/// 优先使用前端通过 `ArrayBuffer` 通道直接送来的原始字节, 只有在没有字节、
/// 或者用字节建流失败时, 才退回到封面 URL。
fn create_cover_stream_ref(
    cover: Option<&CoverPayload>,
    cover_bytes: Option<&[u8]>,
) -> Option<RandomAccessStreamReference> {
    if let Some(bytes) = cover_bytes {
        debug!(
            bytes = bytes.len(),
            "正在用 ArrayBuffer 通道送来的原始字节创建封面"
        );
        if let Some(stream_ref) = create_cover_from_bytes(bytes) {
            return Some(stream_ref);
        }
        warn!("用二进制数据创建封面失败, 回退到封面 URL");
    }

    let Some(payload) = cover else {
        warn!("未提供封面, 将清空现有封面");
        return None;
    };

    create_cover_from_url(payload.url.as_deref())
}

/// 把内存里的图片字节包装成 SMTC 可以消费的随机访问流
fn create_cover_from_bytes(bytes: &[u8]) -> Option<RandomAccessStreamReference> {
    let stream_result: windows::core::Result<RandomAccessStreamReference> = (|| {
        let stream = InMemoryRandomAccessStream::new()?;
        let writer = DataWriter::CreateDataWriter(&stream)?;
        writer.WriteBytes(bytes)?;
        writer.StoreAsync()?.join()?;
        writer.DetachStream()?;
        stream.Seek(0)?;
        RandomAccessStreamReference::CreateFromStream(&stream)
    })();

    match stream_result {
        Ok(stream_ref) => Some(stream_ref),
        Err(e) => {
            error!("创建封面内存流失败: {e:?}");
            None
        }
    }
}

fn create_cover_from_url(url: Option<&str>) -> Option<RandomAccessStreamReference> {
    let url = url?;
    debug!("正在从 URL 创建封面引用: {url}");
    let uri = match Uri::CreateUri(&HSTRING::from(url)) {
        Ok(u) => u,
        Err(e) => {
            warn!("创建 URI 失败 ({url}): {e}");
            return None;
        }
    };

    match RandomAccessStreamReference::CreateFromUri(&uri) {
        Ok(stream_ref) => Some(stream_ref),
        Err(e) => {
            warn!("从 URI 创建流引用失败: {e}");
            None
        }
    }
}

#[instrument(skip(cover_bytes))]
pub fn update_metadata(
    ctx: &SmtcContext,
    payload: &MetadataPayload,
    cover_bytes: Option<&[u8]>,
) -> Result<()> {
    info!(
        title = %payload.song_name,
        artist = %payload.author_name,
        album = %payload.album_name,
        ncm_id = ?payload.ncm_id,
        "正在更新 SMTC 歌曲元数据"
    );

    let thumbnail_stream_ref = create_cover_stream_ref(payload.cover.as_ref(), cover_bytes);

    let smtc = ctx.smtc();
    let updater = smtc.DisplayUpdater()?;
    updater.SetType(MediaPlaybackType::Music)?;

    let props = updater.MusicProperties()?;
    props.SetTitle(&HSTRING::from(&payload.song_name))?;
    props.SetArtist(&HSTRING::from(&payload.author_name))?;
    props.SetAlbumTitle(&HSTRING::from(&payload.album_name))?;

    let genres_collection = props.Genres()?;
    genres_collection.Clear()?;

    // 让部分应用可以精确匹配歌曲
    if let Some(ncm_id) = payload.ncm_id
        && ncm_id > 0
    {
        genres_collection.Append(&HSTRING::from(format!("NCM-{ncm_id}")))?;
    }

    if let Some(stream_ref) = thumbnail_stream_ref.as_ref() {
        updater.SetThumbnail(stream_ref)?;
    } else {
        updater.SetThumbnail(None)?;
        debug!("SMTC 封面已清空");
    }

    updater.Update()?;
    Ok(())
}

/// 设置会话对系统是否可见
///
/// 本函数是字面量开关, 不做任何校验: "开启时会话里必须已有当前歌的元数据"
/// 是前端 (useBackendConnection) 负责维持的约定 —— 后端只做转发, 元数据与
/// 可见性的时序由前端保证, 出现空白卡片时应到前端查调用时序。
///
/// 会话随 dispatcher 常驻, `DisableSmtc` 只把卡片藏起来而不销毁会话;
/// 隐藏期间元数据、时间线等更新照常写入 (各 `update_*` 不检查启用状态),
/// 保证重新启用时展示的就是当前歌曲。媒体键回调是页面级资源, 不随禁用
/// 注销 —— 隐藏的会话不会收到系统派发的按键。
pub fn set_enabled(ctx: &SmtcContext, enabled: bool) -> Result<()> {
    ctx.smtc.SetIsEnabled(enabled)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smtc_events_encode_and_decode_round_trip() {
        use proto::smtc_event::Event;

        let unit_cases = [
            (SmtcEvent::Play, Event::Play(proto::Empty {})),
            (SmtcEvent::Pause, Event::Pause(proto::Empty {})),
            (SmtcEvent::Stop, Event::Stop(proto::Empty {})),
            (SmtcEvent::NextSong, Event::NextSong(proto::Empty {})),
            (
                SmtcEvent::PreviousSong,
                Event::PreviousSong(proto::Empty {}),
            ),
            (
                SmtcEvent::ToggleShuffle,
                Event::ToggleShuffle(proto::Empty {}),
            ),
            (
                SmtcEvent::ToggleRepeat,
                Event::ToggleRepeat(proto::Empty {}),
            ),
        ];

        for (event, expected) in unit_cases {
            let bytes = encode_smtc_event(event);
            assert!(!bytes.is_empty(), "encoded bytes for {event:?}");
            let decoded = proto::SmtcEvent::decode(bytes.as_slice()).unwrap();
            assert_eq!(decoded.event, Some(expected), "event {event:?}");
        }

        let seek_bytes = encode_smtc_event(SmtcEvent::Seek {
            position_ms: 98_765.25,
        });
        assert_ne!(seek_bytes.len(), 0);
        let decoded_seek = proto::SmtcEvent::decode(seek_bytes.as_slice()).unwrap();
        assert_eq!(decoded_seek.event, Some(Event::SeekPositionMs(98_765.25)));
    }
}
