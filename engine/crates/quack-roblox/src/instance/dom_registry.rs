/*!
    Global registry of weak doms that instances live in.

    Historically all instances lived in a single global "internal dom", and
    instances were *transferred* into it on parse and *cloned* out on save.
    That model made it impossible to tell two instances from different place
    files apart when their referents collided (see issue #356), and it never
    freed memory since orphaned instances lived at the root forever.

    Instead, every parsed document and the shared scratch dom used for manually
    created orphans is registered here under a unique [`DomId`]. An [`Instance`]
    is identified by the pair `(dom_id, dom_ref)` and the `dom_id` disambiguates
    referents that happen to collide between separate doms.
*/

use std::{
    collections::{HashMap, VecDeque},
    sync::{LazyLock, Mutex, MutexGuard},
};

use std::{
    collections::HashSet,
    sync::{
        RwLock,
        atomic::{AtomicBool, Ordering},
    },
};

use rbx_dom_weak::{InstanceBuilder as DomInstanceBuilder, WeakDom, types::Ref as DomRef};

pub type DomId = u64;

struct Registry {
    doms: HashMap<DomId, WeakDom>,
    next_id: DomId,
    default_id: Option<DomId>,
    /// Each dom's holder of destroyed instances (see [`lock_subtree`])
    graveyards: HashMap<DomId, DomRef>,
}

static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(|| {
    Mutex::new(Registry {
        doms: HashMap::new(),
        next_id: 1,
        default_id: None,
        graveyards: HashMap::new(),
    })
});

fn lock() -> MutexGuard<'static, Registry> {
    REGISTRY
        .lock()
        .expect("Failed to lock instance dom registry")
}

/**
    Registers a new dom and returns its freshly allocated id.
*/
pub fn register(dom: WeakDom) -> DomId {
    let mut reg = lock();

    let id = reg.next_id;

    reg.next_id += 1;
    reg.doms.insert(id, dom);

    id
}

/**
    Returns the id of the shared default scratch dom, creating it if needed.

    Manually created orphan instances (e.g. `Instance.new(...)`) should live
    here until they are parented into another dom.
*/
pub fn default_dom() -> DomId {
    let mut reg = lock();

    if let Some(id) = reg.default_id
        && reg.doms.contains_key(&id)
    {
        return id;
    }

    let id = reg.next_id;

    reg.next_id += 1;
    reg.doms
        .insert(id, WeakDom::new(DomInstanceBuilder::new("ROOT")));
    reg.default_id = Some(id);

    id
}

/**
    Makes new instances in this dom from now on (Quack): with the game's as the only one, an
    instance not parented yet can already hold a reference to one of the game's.
*/
pub fn set_default_dom(id: DomId) {
    lock().default_id = Some(id);
}

/**
    Runs a closure with shared access to the dom with the given id.

    Returns `None` if no such dom exists (e.g. it was already torn down).

    **NOTE:** The closure must not re-enter the registry (no nested
    [`with`]/[`with_mut`] calls), as the registry lock is held for its duration.
    Collect referents inside the closure and build [`Instance`]s from the
    `&WeakDom` already in hand instead.
*/
pub fn with<R>(dom_id: DomId, f: impl FnOnce(&WeakDom) -> R) -> Option<R> {
    let reg = lock();
    reg.doms.get(&dom_id).map(f)
}

/**
    Runs a closure with mutable access to the dom with the given id.

    Returns `None` if no such dom exists. Same re-entrancy rules as [`with`].
*/
pub fn with_mut<R>(dom_id: DomId, f: impl FnOnce(&mut WeakDom) -> R) -> Option<R> {
    let mut reg = lock();
    reg.doms.get_mut(&dom_id).map(f)
}

/*
    Destroyed instances (Quack): Roblox keeps one alive for whoever still holds it, with its
    properties, no parent and no children, and its Parent locked. Here the destroyed subtree
    stays in its dom under a holder nothing else uses, and its referents are remembered: an
    instance in this set answers that it has no parent, and its old children are not its own.
*/

static LOCKED: LazyLock<RwLock<HashSet<DomRef>>> = LazyLock::new(|| RwLock::new(HashSet::new()));
static ANY_LOCKED: AtomicBool = AtomicBool::new(false);

pub fn is_locked(dom_ref: DomRef) -> bool {
    ANY_LOCKED.load(Ordering::Relaxed)
        && LOCKED
            .read()
            .expect("Failed to lock destroyed set")
            .contains(&dom_ref)
}

pub fn lock_subtree(dom_id: DomId, dom_ref: DomRef) {
    let mut reg = lock();
    let reg = &mut *reg;
    let Some(dom) = reg.doms.get_mut(&dom_id) else {
        return;
    };
    let grave = *reg.graveyards.entry(dom_id).or_insert_with(|| {
        let root = dom.root_ref();
        dom.insert(root, DomInstanceBuilder::new("Folder"))
    });
    dom.transfer_within(dom_ref, grave);
    LOCKED
        .write()
        .expect("Failed to lock destroyed set")
        .extend(collect_subtree(dom, dom_ref));
    ANY_LOCKED.store(true, Ordering::Relaxed);
}

fn collect_subtree(dom: &WeakDom, root: DomRef) -> Vec<DomRef> {
    let mut out = Vec::new();
    let mut queue = VecDeque::from([root]);

    while let Some(referent) = queue.pop_front() {
        out.push(referent);
        if let Some(inst) = dom.get_by_ref(referent) {
            queue.extend(inst.children().iter().copied());
        }
    }

    out
}

/**
    Reparents `child_ref` (currently in `child_dom`) under an optional parent.

    - `parent` is `None`: the instance is orphaned within its current dom (moved
      to that dom's root).
    - `parent` is in the same dom: a cheap `transfer_within`.
    - `parent` is in a different dom: the instance and all of its descendants
      are transferred into the parent's dom. The list of moved referents is
      returned so that callers can re-key any cached userdata; for same-dom
      moves an empty vec is returned.
*/
pub fn reparent(
    child_dom: DomId,
    child_ref: DomRef,
    parent: Option<(DomId, DomRef)>,
) -> Vec<DomRef> {
    let mut reg = lock();
    match parent {
        None => {
            if let Some(dom) = reg.doms.get_mut(&child_dom) {
                let dom_root = dom.root_ref();
                dom.transfer_within(child_ref, dom_root);
            }
            Vec::new()
        }
        Some((parent_dom, parent_ref)) if parent_dom == child_dom => {
            if let Some(dom) = reg.doms.get_mut(&child_dom) {
                dom.transfer_within(child_ref, parent_ref);
            }
            Vec::new()
        }
        Some((parent_dom, parent_ref)) => {
            let moved = match reg.doms.get(&child_dom) {
                Some(dom) => collect_subtree(dom, child_ref),
                None => return Vec::new(),
            };
            // Since we want to use get_disjoint_mut we cannot store doms in a BTreeMap. Unfortunate
            let [src, dst] = reg.doms.get_disjoint_mut([&child_dom, &parent_dom]);
            if let (Some(src), Some(dst)) = (src, dst) {
                src.transfer(child_ref, dst, parent_ref);
                moved
            } else {
                Vec::new()
            }
        }
    }
}
