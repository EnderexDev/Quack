//! The engine's two Roblox libraries: `@lune/roblox` with the part of Lune's interface the
//! runtime uses, and `@quack/engine`, what Lune does not have.

use std::{collections::HashSet, ffi::CString};

use mlua::{ffi, prelude::*};
use quack_roblox::{
    document::{Document, DocumentFormat, DocumentKind},
    instance::{Instance, events, instance_to_lua, instances_to_lua, registry::InstanceRegistry},
};
use rbx_dom_weak::{types::Variant, ustr};

use crate::tree;

pub fn roblox(lua: &Lua) -> LuaResult<LuaTable> {
    let out = lua.create_table()?;
    for pair in quack_roblox::module(lua.clone())?.pairs::<LuaValue, LuaValue>() {
        let (key, value) = pair?;
        out.set(key, value)?;
    }
    out.set(
        "deserializePlace",
        lua.create_function(|lua, bytes: LuaString| {
            let doc = Document::from_bytes(bytes.as_bytes().to_vec(), DocumentKind::Place)
                .into_lua_err()?;
            instance_to_lua(lua, doc.into_data_model_instance().into_lua_err()?)
        })?,
    )?;
    out.set(
        "serializePlace",
        lua.create_function(|lua, game: LuaUserDataRef<Instance>| {
            let doc = Document::from_data_model_instance(*game).into_lua_err()?;
            let bytes = doc
                .to_bytes_with_format(DocumentFormat::Binary)
                .into_lua_err()?;
            lua.create_string(bytes)
        })?,
    )?;
    out.set("implementProperty", lua.create_function(implement_property)?)?;
    out.set(
        "implementMethod",
        lua.create_function(
            |lua, (class, name, method): (String, String, LuaFunction)| {
                InstanceRegistry::insert_method(lua, &class, &name, method).into_lua_err()
            },
        )?,
    )?;
    out.set_readonly(true);
    Ok(out)
}

fn implement_property(
    lua: &Lua,
    (class, name, getter, setter): (String, String, LuaFunction, Option<LuaFunction>),
) -> LuaResult<()> {
    let setter = match setter {
        Some(setter) => setter,
        None => {
            let name = name.clone();
            lua.create_function(move |_, _: LuaMultiValue| {
                Err::<(), _>(LuaError::runtime(format!("Property '{name}' is read-only")))
            })?
        }
    };
    InstanceRegistry::insert_property_getter(lua, &class, &name, getter).into_lua_err()?;
    InstanceRegistry::insert_property_setter(lua, &class, &name, setter).into_lua_err()
}

const LUAU: [&str; 38] = [
    "_VERSION", "assert", "bit32", "buffer", "collectgarbage", "coroutine", "debug", "error",
    "gcinfo", "getfenv", "getmetatable", "integer", "ipairs", "loadstring", "math", "newproxy",
    "next", "os", "pairs", "pcall", "print", "rawequal", "rawget", "rawlen", "rawset", "select",
    "setfenv", "setmetatable", "string", "table", "tonumber", "tostring", "type", "typeof",
    "unpack", "utf8", "vector", "xpcall",
];

/// The names Roblox's compiler never resolves ahead: each script or realm has its own
const MUTABLE: [&str; 10] = [
    "Game", "Workspace", "_G", "game", "plugin", "script", "shared", "workspace", "require", "Enum",
];

pub fn engine(lua: &Lua) -> LuaResult<LuaTable> {
    let out = lua.create_table()?;
    out.set("version", env!("CARGO_PKG_VERSION"))?;

    // Luau's own library, for an environment that starts from nothing
    let luau = lua.create_table()?;
    for name in LUAU {
        luau.set(name, lua.globals().get::<LuaValue>(name)?)?;
    }
    out.set("luau", luau)?;

    // loadTree(path): the sourcemap's tree -> game, { { instance, file } }
    // The ModuleScript a cloned one was copied from, which has the file (main.luau's require)
    out.set(
        "copiedFrom",
        lua.create_function(|lua, inst: LuaUserDataRef<Instance>| {
            inst.copied_from()
                .map(|original| instance_to_lua(lua, original))
                .transpose()
        })?,
    )?;
    out.set(
        "loadTree",
        lua.create_function(|lua, path: String| {
            let tree = tree::read(&path).map_err(LuaError::runtime)?;
            let (game, scripts) = tree.into_instances().into_lua_err()?;
            let list = lua.create_table_with_capacity(scripts.len(), 0)?;
            for (inst, file) in scripts {
                let entry = lua.create_table_with_capacity(2, 0)?;
                entry.push(instance_to_lua(lua, inst)?)?;
                entry.push(file)?;
                list.push(entry)?;
            }
            Ok((instance_to_lua(lua, game)?, list))
        })?,
    )?;

    // count(root): its descendants
    out.set(
        "count",
        lua.create_function(|_, root: LuaUserDataRef<Instance>| {
            Ok(root.with_dom(|dom| dom.descendants_of(root.dom_ref).count() - 1))
        })?,
    )?;

    // readFile(path): a script's text, nil when it cannot be read. Read at once: fs.readFile hands
    // each one to another thread and comes back a turn of the scheduler later
    out.set(
        "readFile",
        lua.create_function(|lua, path: String| match std::fs::read(path) {
            Ok(bytes) => Ok(Some(lua.create_string(bytes)?)),
            Err(_) => Ok(None),
        })?,
    )?;

    // observe(fn): told of every change (quack_roblox::instance::events)
    out.set(
        "observe",
        lua.create_function(|lua, f: LuaFunction| {
            events::observe(lua, f);
            Ok(())
        })?,
    )?;
    out.set(
        "watch",
        lua.create_function(|lua, inst: LuaUserDataRef<Instance>| {
            events::watch(lua, &inst);
            Ok(())
        })?,
    )?;
    out.set(
        "watchTree",
        lua.create_function(|lua, ()| {
            events::watch_tree(lua);
            Ok(())
        })?,
    )?;
    out.set(
        "watchTags",
        lua.create_function(|lua, ()| {
            events::watch_tags(lua);
            Ok(())
        })?,
    )?;
    out.set(
        "watchedIn",
        lua.create_function(|lua, inst: LuaUserDataRef<Instance>| {
            instances_to_lua(lua, events::watched_in(lua, &inst))
        })?,
    )?;

    // tagged(root, tag): the instances under root with a tag, root itself left out
    out.set(
        "tagged",
        lua.create_function(|lua, (root, tag): (LuaUserDataRef<Instance>, String)| {
            instances_to_lua(lua, with_tag(&root, |t| t == tag))
        })?,
    )?;
    // taggedIn(inst): inst and its descendants that have any tag at all
    out.set(
        "taggedIn",
        lua.create_function(|lua, inst: LuaUserDataRef<Instance>| {
            let mut all = with_tag(&inst, |_| true);
            if !inst.get_tags().is_empty() {
                all.insert(0, *inst);
            }
            instances_to_lua(lua, all)
        })?,
    )?;
    // allTags(root): every tag in use under root
    out.set(
        "allTags",
        lua.create_function(|_, root: LuaUserDataRef<Instance>| {
            let mut seen = HashSet::new();
            let mut out = Vec::new();
            for inst in with_tag(&root, |_| true) {
                for tag in inst.get_tags() {
                    if seen.insert(tag.clone()) {
                        out.push(tag);
                    }
                }
            }
            Ok(out)
        })?,
    )?;

    // load(source, name, env): a script with an environment of its own, compiled as Roblox does.
    // The environment is marked safe, so library calls take Luau's fast path; `typeof` is left
    // out of it, as the runtime's own one also knows the types it simulates.
    out.set(
        "load",
        lua.create_function(load)?,
    )?;
    Ok(out)
}

fn load(
    lua: &Lua,
    (source, name, env): (LuaString, String, LuaTable),
) -> LuaResult<LuaFunction> {
    let code = mlua::chunk::Compiler::new()
        .set_mutable_globals(MUTABLE)
        .set_disabled_builtins(["typeof"])
        .compile(source.as_bytes())
        .map_err(|e| match e {
            // the compiler says `:line: message`; the chunk's name goes before it, as Luau does
            LuaError::SyntaxError {
                message,
                incomplete_input,
            } => LuaError::SyntaxError {
                message: format!("{}:{message}", name.trim_start_matches('=')),
                incomplete_input,
            },
            e => e,
        })?;
    env.set_safeenv(true);
    let chunk = CString::new(name).into_lua_err()?;
    // Luau resolves `math.floor` or `require` as it loads, in the globals of the thread that
    // loads, never in the environment it is given: the thread gets the environment as its own
    // globals, as each script of Roblox has. Loading never yields and leaves one value.
    unsafe {
        lua.exec_raw::<LuaFunction>(env, |state| {
            let thread = ffi::lua_newthread(state);
            ffi::lua_pushvalue(state, 1);
            ffi::lua_xmove(state, thread, 1);
            ffi::lua_replace(thread, ffi::LUA_GLOBALSINDEX);
            let status = ffi::luau_load(
                thread,
                chunk.as_ptr(),
                code.as_ptr().cast(),
                code.len(),
                0,
            );
            ffi::lua_xmove(thread, state, 1);
            if status != ffi::LUA_OK {
                ffi::lua_error(state);
            }
            ffi::lua_replace(state, 1);
            ffi::lua_settop(state, 1);
        })
    }
}

/// The descendants one of whose tags `wanted` accepts, read in the dom without making a value
/// for each instance
fn with_tag(root: &Instance, wanted: impl Fn(&str) -> bool) -> Vec<Instance> {
    let key = ustr("Tags");
    let refs: Vec<_> = root.with_dom(|dom| {
        dom.descendants_of(root.dom_ref)
            .skip(1)
            .filter(|inst| match inst.properties.get(&key) {
                Some(Variant::Tags(tags)) => tags.iter().any(&wanted),
                _ => false,
            })
            .map(rbx_dom_weak::Instance::referent)
            .collect()
    });
    refs.into_iter()
        .filter_map(|r| Instance::new_opt(root.dom_id, r))
        .filter(|i| root.is_locked() || !i.is_locked())
        .collect()
}
