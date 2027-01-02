//! `require` for the runtime's own files: `@lune/...` (Lune's libraries), `@quack/engine` (this
//! engine's own) and `./name`, a file next to the one that runs. A game's require is the
//! runtime's (`main.luau`), never this one.

use std::{
    cell::RefCell,
    collections::HashMap,
    path::{Path, PathBuf},
};

use mlua::prelude::*;

pub fn create(lua: &Lua, dir: &Path) -> LuaResult<LuaFunction> {
    let dir: PathBuf = dir.to_path_buf();
    let loaded: RefCell<HashMap<String, LuaValue>> = RefCell::default();
    lua.create_function(move |lua, name: String| {
        if let Some(value) = loaded.borrow().get(&name) {
            return Ok(value.clone());
        }
        let value = match name.as_str() {
            "@lune/datetime" => lune_std_datetime::module(lua.clone())?.into_lua(lua)?,
            "@lune/fs" => lune_std_fs::module(lua.clone())?.into_lua(lua)?,
            "@lune/luau" => lune_std_luau::module(lua.clone())?.into_lua(lua)?,
            "@lune/process" => lune_std_process::module(lua.clone())?.into_lua(lua)?,
            "@lune/serde" => lune_std_serde::module(lua.clone())?.into_lua(lua)?,
            "@lune/stdio" => lune_std_stdio::module(lua.clone())?.into_lua(lua)?,
            "@lune/task" => lune_std_task::module(lua.clone())?.into_lua(lua)?,
            "@lune/roblox" => crate::native::roblox(lua)?.into_lua(lua)?,
            "@quack/engine" => crate::native::engine(lua)?.into_lua(lua)?,
            _ => match name.strip_prefix("./") {
                Some(file) => {
                    let path = dir.join(format!("{file}.luau"));
                    let source = std::fs::read(&path).map_err(|e| {
                        LuaError::runtime(format!("require(\"{name}\"): {}: {e}", path.display()))
                    })?;
                    lua.load(source).set_name(format!("={file}")).call(())?
                }
                None => {
                    return Err(LuaError::runtime(format!(
                        "require(\"{name}\"): this engine has no such library"
                    )));
                }
            },
        };
        loaded.borrow_mut().insert(name, value.clone());
        Ok(value)
    })
}
