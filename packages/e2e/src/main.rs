//! 无状态 Windows GSMTC 与隐藏会话窗口探测 CLI。

mod cli;
mod probe;
mod window;

use std::process::ExitCode;

use anyhow::{
    Context,
    Result,
};
use clap::Parser;
use serde::Serialize;
use windows::Win32::{
    Foundation::RPC_E_CHANGED_MODE,
    System::WinRT::{
        RO_INIT_MULTITHREADED,
        RoInitialize,
    },
};

use crate::cli::{
    Cli,
    Command,
};

#[derive(Serialize)]
struct ErrorPayload<'a> {
    error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<&'a str>,
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => code,
        Err(err) => {
            let payload = ErrorPayload {
                error: format!("{err:#}"),
                command: None,
            };
            if let Ok(json) = serde_json::to_string(&payload) {
                eprintln!("{json}");
            } else {
                eprintln!("{err:#}");
            }
            ExitCode::from(1)
        }
    }
}

fn run() -> Result<ExitCode> {
    let cli = Cli::parse();

    match cli.command {
        Command::Snapshot(filter) => {
            init_mta()?;
            let out = probe::snapshot(&filter)?;
            print_json(&out)?;
            Ok(ExitCode::SUCCESS)
        }
        Command::Wait(args) => {
            init_mta()?;
            let out = probe::wait(&args)?;
            print_json(&out)?;
            Ok(if out.matched {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(1)
            })
        }
        Command::Record(args) => {
            init_mta()?;
            probe::record(&args)?;
            Ok(ExitCode::SUCCESS)
        }
        Command::Cmd(args) => {
            init_mta()?;
            let out = probe::command(&args)?;
            print_json(&out)?;
            Ok(if out.accepted {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(1)
            })
        }
        Command::Window(args) => {
            let out = window::check(&args);
            print_json(&out)?;
            Ok(ExitCode::SUCCESS)
        }
    }
}

fn init_mta() -> Result<()> {
    // SAFETY: 在当前线程首次访问 WinRT 对象前初始化多线程套间。
    match unsafe { RoInitialize(RO_INIT_MULTITHREADED) } {
        Ok(()) => Ok(()),
        Err(e) if e.code() == RPC_E_CHANGED_MODE => Ok(()),
        Err(e) => Err(e).context("RoInitialize(RO_INIT_MULTITHREADED) 失败"),
    }
}

fn print_json(value: &impl Serialize) -> Result<()> {
    println!("{}", serde_json::to_string(value)?);
    Ok(())
}
