//! Quack's Luau engine: one process that runs a Luau file with Roblox's instances.
//!
//!   quack-engine run <file.luau> [args...]
//!   quack-engine --version
//!
//! Quack Test starts it with `src/quacktest/runtime/main.luau` (see `src/quacktest/runner.ts`).
//! The same runtime runs on Lune's own binary, the way back: what only this engine has is the
//! module `@quack/engine`, and the runtime asks for it only when Quack says this engine runs it.

mod native;
mod require;
mod tree;

use std::{
    path::Path,
    process::ExitCode,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use lune_utils::process::{ProcessArgs, ProcessEnv, ProcessJitEnablement};
use mlua::prelude::*;
use mlua_luau_scheduler::{Functions, Scheduler};

/// The tree's depth and Luau's own recursion need more than Windows' 1 MB main stack
const STACK: usize = 256 * 1024 * 1024;

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let command = args.next();
    let file = args.next();
    match (command.as_deref().and_then(|c| c.to_str()), file) {
        (Some("--version"), _) => {
            println!("quack-engine {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        (Some("run"), Some(file)) => {
            let rest: Vec<_> = args.collect();
            std::thread::Builder::new()
                .stack_size(STACK)
                .spawn(move || match run(Path::new(&file), rest) {
                    Ok(code) => ExitCode::from(code),
                    Err(e) => {
                        eprintln!("{e}");
                        ExitCode::FAILURE
                    }
                })
                .expect("the engine's thread starts")
                .join()
                .unwrap_or(ExitCode::FAILURE)
        }
        _ => {
            eprintln!("usage: quack-engine run <file.luau> [args...]");
            ExitCode::FAILURE
        }
    }
}

fn run(file: &Path, args: Vec<std::ffi::OsString>) -> LuaResult<u8> {
    let source = std::fs::read(file)
        .map_err(|e| LuaError::runtime(format!("{} could not be read: {e}", file.display())))?;

    let lua = Lua::new();
    let sched = Scheduler::new(lua.clone());
    let fns = Functions::new(lua.clone())?;
    // Luau's own resume and wrap do not know the scheduler
    let co = lua.globals().get::<LuaTable>("coroutine")?;
    co.set("resume", fns.resume.clone())?;
    co.set("wrap", fns.wrap.clone())?;
    for name in ["print", "warn"] {
        lua.globals().set(name, lua.create_function(say)?)?;
    }

    lua.set_app_data(args.into_iter().collect::<ProcessArgs>());
    lua.set_app_data(ProcessEnv::current());
    lua.set_app_data(ProcessJitEnablement::new(true));

    let dir = file.parent().unwrap_or(Path::new("."));
    lua.globals().set("require", require::create(&lua, dir)?)?;
    lua.sandbox(true)?;
    lua.enable_jit(true);

    let errored = Arc::new(AtomicBool::new(false));
    let any = Arc::clone(&errored);
    sched.set_error_callback(move |e| {
        any.store(true, Ordering::SeqCst);
        eprintln!("{e}");
    });
    let name = file.file_stem().unwrap_or_default().to_string_lossy();
    sched.push_thread_back(lua.load(source).set_name(format!("={name}")), ())?;
    async_io::block_on(sched.run());
    Ok(sched
        .get_exit_code()
        .unwrap_or(u8::from(errored.load(Ordering::SeqCst))))
}

/// The runtime's own prints (a game's never reach this): stdout, which Quack reads line by line
#[allow(clippy::unnecessary_wraps)]
fn say(_: &Lua, args: LuaMultiValue) -> LuaResult<()> {
    let text: Vec<String> = args
        .iter()
        .map(|v| v.to_string().unwrap_or_else(|e| e.to_string()))
        .collect();
    println!("{}", text.join(" "));
    Ok(())
}
