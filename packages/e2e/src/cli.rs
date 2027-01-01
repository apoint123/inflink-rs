//! `gsmtc-probe` 命令行参数定义（基于 `clap` derive）。

use clap::{
    ArgAction,
    Args,
    Parser,
    Subcommand,
    ValueEnum,
};

/// 无状态 Windows GSMTC 与隐藏会话窗口探测 CLI。
#[derive(Debug, Parser)]
#[command(name = "gsmtc-probe", about)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

/// 顶层子命令。
#[derive(Debug, Subcommand)]
pub enum Command {
    /// 拉取一次当前匹配的 GSMTC 会话快照。
    Snapshot(SessionFilter),
    /// 监听事件并等待会话满足指定条件，超时返回退出码 1。
    Wait(WaitArgs),
    /// 在有限时间窗口内录制会话变更事件流为 JSONL。
    Record(RecordArgs),
    /// 向匹配会话下发一次反向媒体控制指令。
    Cmd(ControlArgs),
    /// 检查 SMTC 隐藏窗口与宿主主窗口，可选触发激活测试。
    Window(WindowArgs),
}

/// GSMTC 会话筛选条件。
#[derive(Debug, Clone, Default, Args)]
pub struct SessionFilter {
    /// 精确匹配 Genres 中的 `NCM-<id>`。
    #[arg(long, global = true)]
    pub ncm_id: Option<String>,
    /// 按子串（忽略大小写）匹配 `SourceAppUserModelId`。
    #[arg(long, global = true)]
    pub source_app: Option<String>,
    /// 按子串（忽略大小写）匹配曲目标题（用于筛选会话）。
    #[arg(id = "match_title", long = "match-title", global = true)]
    pub title_contains: Option<String>,
}

/// `wait` 子命令参数。
#[derive(Debug, Clone, Args)]
pub struct WaitArgs {
    #[command(flatten)]
    pub filter: SessionFilter,
    /// 超时时间（毫秒）。
    #[arg(long, default_value_t = 5_000)]
    pub timeout_ms: u64,
    /// 兜底轮询间隔（毫秒，最小 20）。
    #[arg(long, default_value_t = 100, value_parser = clap::value_parser!(u64).range(20..))]
    pub poll_ms: u64,
    /// 期望会话是否存在（true|false）。
    #[arg(long, action = ArgAction::Set)]
    pub visible: Option<bool>,
    /// 精确匹配曲目标题。
    #[arg(long)]
    pub title: Option<String>,
    /// 忽略大小写匹配曲目标题子串。
    #[arg(long)]
    pub title_contains: Option<String>,
    /// 要求 Genres 包含指定条目。
    #[arg(long)]
    pub genre: Option<String>,
    /// 播放状态（Playing|Paused|Stopped|Opened|Closed|Changing）。
    #[arg(long)]
    pub status: Option<String>,
    /// 是否存在可读缩略图（true|false）。
    #[arg(long, action = ArgAction::Set)]
    pub has_thumbnail: Option<bool>,
    /// 随机播放开关（true|false）。
    #[arg(long, action = ArgAction::Set)]
    pub shuffle: Option<bool>,
    /// 循环播放模式（None|Track|List）。
    #[arg(long)]
    pub repeat: Option<String>,
    /// 当前进度下界（毫秒，含）。
    #[arg(long, value_parser = parse_finite_f64)]
    pub min_position_ms: Option<f64>,
    /// 当前进度上界（毫秒，含）。
    #[arg(long, value_parser = parse_finite_f64)]
    pub max_position_ms: Option<f64>,
}

/// `record` 子命令参数。
#[derive(Debug, Clone, Args)]
pub struct RecordArgs {
    #[command(flatten)]
    pub filter: SessionFilter,
    /// 录制总时长（毫秒）。
    #[arg(long, default_value_t = 3_000)]
    pub duration_ms: u64,
    /// 兜底轮询间隔（毫秒，最小 20）。
    #[arg(long, default_value_t = 150, value_parser = clap::value_parser!(u64).range(20..))]
    pub poll_ms: u64,
    /// JSONL 输出文件路径（省略则写入 stdout）。
    #[arg(long = "out")]
    pub out_path: Option<String>,
}

/// `cmd` 子命令参数。
#[derive(Debug, Clone, Args)]
pub struct ControlArgs {
    #[command(subcommand)]
    pub action: ControlAction,
    #[command(flatten)]
    pub filter: SessionFilter,
}

/// 反向媒体控制动作。
#[derive(Debug, Clone, PartialEq, Subcommand)]
pub enum ControlAction {
    /// 播放。
    Play,
    /// 暂停。
    Pause,
    /// 停止。
    Stop,
    /// 下一首。
    Next,
    /// 上一首。
    #[command(alias = "previous")]
    Prev,
    /// 跳转到指定进度（毫秒）。
    Seek {
        #[arg(value_parser = parse_finite_f64)]
        position_ms: f64,
    },
    /// 设置随机播放开关。
    Shuffle {
        #[arg(action = ArgAction::Set)]
        enabled: bool,
    },
    /// 设置循环播放模式。
    Repeat {
        #[arg(value_enum, ignore_case = true)]
        mode: RepeatArg,
    },
}

/// 循环模式参数。
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum RepeatArg {
    None,
    #[value(alias = "one")]
    Track,
    #[value(alias = "all")]
    List,
}

/// `window` 子命令参数。
#[derive(Debug, Clone, Args)]
pub struct WindowArgs {
    /// 仅匹配指定进程 PID 的窗口。
    #[arg(long)]
    pub pid: Option<u32>,
    /// 隐藏 SMTC 会话窗口类名。
    #[arg(long = "class", default_value = "InfLink-rs SMTC window")]
    pub class_name: String,
    /// 宿主主窗口类名。
    #[arg(long = "main-class", default_value = "OrpheusBrowserHost")]
    pub main_class_name: String,
    /// 向匹配到的隐藏窗口发送 `WM_ACTIVATE` 并检查主窗口是否置前。
    #[arg(
        long,
        default_value_t = false,
        default_missing_value = "true",
        num_args = 0..=1,
        action = ArgAction::Set
    )]
    pub activate: bool,
}

fn parse_finite_f64(raw: &str) -> Result<f64, String> {
    let parsed = raw
        .parse::<f64>()
        .map_err(|_| format!("需要合法数值，收到: {raw}"))?;
    if !parsed.is_finite() {
        return Err(format!("数值不能为 NaN 或无穷大: {raw}"));
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_wait_flags_with_inline_and_separate_values() {
        let cli = Cli::try_parse_from([
            "gsmtc-probe",
            "wait",
            "--ncm-id",
            "12345",
            "--timeout-ms=2500",
            "--visible",
            "true",
            "--has-thumbnail=false",
            "--min-position-ms",
            "1200.5",
        ])
        .expect("parse wait args");

        let Command::Wait(wait) = cli.command else {
            panic!("expected Wait command");
        };
        assert_eq!(wait.filter.ncm_id.as_deref(), Some("12345"));
        assert_eq!(wait.timeout_ms, 2500);
        assert_eq!(wait.visible, Some(true));
        assert_eq!(wait.has_thumbnail, Some(false));
        assert_eq!(wait.min_position_ms, Some(1200.5));
    }

    #[test]
    fn parses_control_actions() {
        let seek = Cli::try_parse_from([
            "gsmtc-probe",
            "cmd",
            "seek",
            "42000",
            "--source-app",
            "cloudmusic",
        ])
        .expect("parse cmd seek");
        let Command::Cmd(ctrl) = seek.command else {
            panic!("expected Cmd command");
        };
        assert_eq!(
            ctrl.action,
            ControlAction::Seek {
                position_ms: 42_000.0
            }
        );
        assert_eq!(ctrl.filter.source_app.as_deref(), Some("cloudmusic"));

        let repeat = Cli::try_parse_from(["gsmtc-probe", "cmd", "repeat", "track"])
            .expect("parse cmd repeat");
        let Command::Cmd(ctrl_repeat) = repeat.command else {
            panic!("expected Cmd command");
        };
        assert_eq!(
            ctrl_repeat.action,
            ControlAction::Repeat {
                mode: RepeatArg::Track
            }
        );
    }

    #[test]
    fn parses_window_activate_flag_and_value() {
        let flag = Cli::try_parse_from(["gsmtc-probe", "window", "--activate"])
            .expect("parse window --activate");
        let Command::Window(win) = flag.command else {
            panic!("expected Window command");
        };
        assert!(win.activate);

        let explicit = Cli::try_parse_from(["gsmtc-probe", "window", "--activate=false"])
            .expect("parse window --activate=false");
        let Command::Window(win_false) = explicit.command else {
            panic!("expected Window command");
        };
        assert!(!win_false.activate);
    }

    #[test]
    fn rejects_non_finite_seek_and_short_poll_interval() {
        assert!(Cli::try_parse_from(["gsmtc-probe", "cmd", "seek", "NaN"]).is_err());
        assert!(Cli::try_parse_from(["gsmtc-probe", "wait", "--poll-ms", "5"]).is_err());
        assert!(Cli::try_parse_from(["gsmtc-probe", "window", "--ncm-id", "1"]).is_err());
    }

    #[test]
    fn verifies_clap_command_definition() {
        use clap::CommandFactory;
        Cli::command().debug_assert();
    }
}
