/*!
    What Quack's engine adds to Lune's instances: one observer told of every change Roblox has a
    signal for. Lune has no such hook, so a runtime on it can only compare values each frame.

    The observer is a Lua function called inside the write, with the change already made:

    - `("property", inst, name)` and `("attribute", inst, name)`, for a watched instance
    - `("parent", inst, old, new)`, while the tree is observed
    - `("tag", inst, tag, added)`, while tags are observed
    - `("destroying", inst, watched)`, before the parent changes, and `("destroyed", inst,
      watched)` after everything else: `watched` lists the watched instances it takes with it

    It queues and returns: the handlers run later, as deferred signals do.
*/

use std::collections::HashSet;

use mlua::prelude::*;
use rbx_dom_weak::types::Ref as DomRef;

use super::{Instance, instance_to_lua, opt_instance_to_lua};

pub struct Observer {
    callback: LuaFunction,
    watched: HashSet<DomRef>,
    tree: bool,
    tags: bool,
}

/// Sets the function told of every change
pub fn observe(lua: &Lua, callback: LuaFunction) {
    lua.set_app_data(Observer {
        callback,
        watched: HashSet::new(),
        tree: false,
        tags: false,
    });
}

/// Starts telling the observer of this instance's own properties and attributes
pub fn watch(lua: &Lua, inst: &Instance) {
    if let Some(mut o) = lua.app_data_mut::<Observer>() {
        o.watched.insert(inst.dom_ref);
    }
}

pub fn watch_tree(lua: &Lua) {
    if let Some(mut o) = lua.app_data_mut::<Observer>() {
        o.tree = true;
    }
}

pub fn watch_tags(lua: &Lua) {
    if let Some(mut o) = lua.app_data_mut::<Observer>() {
        o.tags = true;
    }
}

/// The function to call when `wanted` says this change is observed; no borrow is held after
fn callback(lua: &Lua, wanted: impl Fn(&Observer) -> bool) -> Option<LuaFunction> {
    let o = lua.app_data_ref::<Observer>()?;
    wanted(&o).then(|| o.callback.clone())
}

pub(crate) fn is_watched(lua: &Lua, inst: &Instance) -> bool {
    lua.app_data_ref::<Observer>()
        .is_some_and(|o| o.watched.contains(&inst.dom_ref))
}

/// The watched instances among this one and its descendants
pub fn watched_in(lua: &Lua, inst: &Instance) -> Vec<Instance> {
    let Some(o) = lua.app_data_ref::<Observer>() else {
        return Vec::new();
    };
    if o.watched.is_empty() {
        return Vec::new();
    }
    std::iter::once(*inst)
        .chain(inst.get_descendants())
        .filter(|i| o.watched.contains(&i.dom_ref))
        .collect()
}

pub(crate) fn property(lua: &Lua, inst: &Instance, name: &str) -> LuaResult<()> {
    match callback(lua, |o| o.watched.contains(&inst.dom_ref)) {
        Some(f) => f.call(("property", instance_to_lua(lua, *inst)?, name)),
        None => Ok(()),
    }
}

pub(crate) fn attribute(lua: &Lua, inst: &Instance, name: &str) -> LuaResult<()> {
    match callback(lua, |o| o.watched.contains(&inst.dom_ref)) {
        Some(f) => f.call(("attribute", instance_to_lua(lua, *inst)?, name)),
        None => Ok(()),
    }
}

pub(crate) fn parent(
    lua: &Lua,
    inst: &Instance,
    old: Option<Instance>,
    new: Option<Instance>,
) -> LuaResult<()> {
    if old == new {
        return Ok(());
    }
    match callback(lua, |o| o.tree) {
        Some(f) => f.call((
            "parent",
            instance_to_lua(lua, *inst)?,
            opt_instance_to_lua(lua, old)?,
            opt_instance_to_lua(lua, new)?,
        )),
        None => Ok(()),
    }
}

pub(crate) fn tag(lua: &Lua, inst: &Instance, tag: &str, added: bool) -> LuaResult<()> {
    match callback(lua, |o| o.tags) {
        Some(f) => f.call(("tag", instance_to_lua(lua, *inst)?, tag, added)),
        None => Ok(()),
    }
}

/// Destroys an instance as Roblox does, telling the observer at each step
pub(crate) fn destroy(lua: &Lua, inst: &Instance) -> LuaResult<()> {
    if inst.is_locked() {
        return Ok(());
    }
    let taken = watched_in(lua, inst);
    let list = if taken.is_empty() {
        None
    } else {
        Some(super::instances_to_lua(lua, taken)?)
    };
    let observer = callback(lua, |_| true);
    if let (Some(f), Some(list)) = (&observer, &list) {
        f.call::<()>(("destroying", instance_to_lua(lua, *inst)?, list))?;
    }
    let old = inst.get_parent();
    inst.set_parent(None);
    parent(lua, inst, old, None)?;
    inst.lock();
    if let (Some(f), Some(list)) = (&observer, &list) {
        f.call::<()>(("destroyed", instance_to_lua(lua, *inst)?, list))?;
    }
    Ok(())
}
