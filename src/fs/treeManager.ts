import { InstanceData } from "../ipc/messages.js";
import { log } from "../util/log.js";
import { config } from "../config.js";
import { isScriptClassName } from "../util/scriptFile.js";
import { deleteLog, type DeleteOrigin } from "../util/deleteLog.js";

/**
 * Represents a node in the virtual DataModel tree
 */
export interface TreeNode {
  guid: string;
  className: string;
  name: string;
  path: string[];
  parentGuid?: string | null;
  source?: string;
  children: Map<string, TreeNode>;
  parent?: TreeNode;
  /** This subtree's text in the sourcemap (sourcemap/generator.ts), until something in it changes */
  mapText?: MapText;
}

/** A subtree's sourcemap text, in pieces: a piece nothing changed is written again as it is */
export interface MapText {
  parts: (Buffer | MapText)[];
}

/**
 * The sourcemap text of this node is out of date, and so is that of everything it is inside of.
 * Bounded: a loop in the tree (refused by TreeManager, but walked by nothing unbounded) ends it.
 */
export function forgetMapText(node: TreeNode | undefined): void {
  for (let current = node, steps = 0; current && steps < 10_000; current = current.parent, steps++) {
    current.mapText = undefined;
  }
}

/**
 * Manages the in-memory representation of Studio's DataModel
 */
export class TreeManager {
  /**
   * While a daemon prepares its successor: every guid changed since (from Studio or the disk),
   * or "all" after a whole new snapshot. The successor started from the tree as it was, and
   * gets only these at the switch.
   */
  private journal: Set<string> | "all" | null = null;

  public startJournal(): void {
    this.journal = new Set();
  }

  public takeJournal(): Set<string> | "all" | null {
    const taken = this.journal;
    this.journal = null;
    return taken;
  }

  private noteChange(guid: string): void {
    if (this.journal && this.journal !== "all") this.journal.add(guid);
  }

  private nodes: Map<string, TreeNode> = new Map();
  // Single TreeNode in the common unique-path case; promoted to Set only on same-name siblings
  // (avoids allocating ~261k Set objects per full snapshot)
  private pathIndex: Map<string, TreeNode | Set<TreeNode>> = new Map();
  private root: TreeNode | null = null;
  // Quack: nodes whose parent has not arrived yet, by the parent's GUID
  private orphansByParentGuid: Map<string, Map<string, TreeNode>> = new Map();
  /**
   * Quack: why the tree stopped matching Studio, until the daemon takes it (and asks Studio for
   * its whole place). Set when a change would make a node its own ancestor: on 12/12/26 an update
   * for the Exxo place gave a rig's guid a parent inside that same rig, and walking the loop held
   * the daemon at 100% CPU for good (2.7 M queued nodes, paths 117k names long, ~1 GB).
   */
  private inconsistency: string | null = null;

  public takeInconsistency(): string | null {
    const taken = this.inconsistency;
    this.inconsistency = null;
    return taken;
  }

  private describe(node: TreeNode): string {
    return `${node.className} "${node.name}" (${node.guid}) at ${node.path.join("/")}`;
  }

  /** Whether hanging `node` under `parent` would make it its own ancestor */
  private wouldCycle(node: TreeNode, parent: TreeNode): boolean {
    // Bounded by the node count: an existing loop elsewhere must not hang this walk either
    let steps = this.nodes.size + 1;
    for (let current: TreeNode | undefined = parent; current && steps > 0; current = current.parent, steps--) {
      if (current === node) return true;
    }
    return steps <= 0;
  }

  private refuseCycle(node: TreeNode, parent: TreeNode, incomingPath: string[]): void {
    const why = `${this.describe(node)} cannot go under ${this.describe(parent)}: that is inside it (update said ${incomingPath.join("/")})`;
    log.warn(`Tree: refused a parent loop. ${why}. Asking Studio for the whole place.`);
    this.inconsistency ??= why;
  }

  private pathKey(path: string[]): string {
    return path.join("\u0000");
  }

  private addToPathIndex(node: TreeNode): void {
    const key = this.pathKey(node.path);
    const existing = this.pathIndex.get(key);
    if (!existing) {
      this.pathIndex.set(key, node);
    } else if (existing instanceof Set) {
      existing.add(node);
    } else if (existing !== node) {
      this.pathIndex.set(key, new Set([existing, node]));
    }
  }

  private removeFromPathIndex(node: TreeNode): void {
    const key = this.pathKey(node.path);
    const existing = this.pathIndex.get(key);
    if (!existing) return;
    if (existing instanceof Set) {
      existing.delete(node);
      if (existing.size === 0) {
        this.pathIndex.delete(key);
      } else if (existing.size === 1) {
        const only = existing.values().next().value;
        if (only) this.pathIndex.set(key, only);
      }
    } else if (existing === node) {
      this.pathIndex.delete(key);
    }
  }

  private registerSubtree(node: TreeNode): void {
    const stack: TreeNode[] = [node];

    while (stack.length > 0) {
      const current = stack.pop()!;
      this.addToPathIndex(current);

      for (const child of current.children.values()) {
        stack.push(child);
      }
    }
  }

  private unregisterSubtree(node: TreeNode): void {
    const stack: TreeNode[] = [node];

    while (stack.length > 0) {
      const current = stack.pop()!;
      this.removeFromPathIndex(current);

      for (const child of current.children.values()) {
        stack.push(child);
      }
    }
  }

  public updateInstance(instance: InstanceData): {
    node: TreeNode;
    pathChanged: boolean;
    nameChanged: boolean;
    parentChanged: boolean;
    isNew: boolean;
    prevPath?: string[];
    prevName?: string;
  } | null {
    this.noteChange(instance.guid);
    const existing = this.nodes.get(instance.guid);
    const hasParentHint = instance.parentGuid !== undefined;
    const incomingParentGuid = hasParentHint
      ? (instance.parentGuid ?? null)
      : null;

    if (existing) {
      const prevPath = [...existing.path];
      const prevName = existing.name;
      const pathChanged = !this.pathsEqual(existing.path, instance.path);
      const nameChanged = existing.name !== instance.name;
      const currentParentGuid =
        existing.parent?.guid ?? existing.parentGuid ?? null;
      const nextParentGuid = hasParentHint
        ? incomingParentGuid
        : currentParentGuid;
      const parentChanged =
        hasParentHint && nextParentGuid !== currentParentGuid;

      const nextSource =
        instance.source !== undefined ? instance.source : existing.source;

      const structural = pathChanged || nameChanged || parentChanged;
      // The sourcemap holds names, classes and the hierarchy: the old parents' text and the new
      const mapped = structural || existing.className !== instance.className;
      if (mapped) forgetMapText(existing);
      if (structural) {
        this.unregisterSubtree(existing);
      }

      existing.className = instance.className;
      existing.source = nextSource;

      if (structural) {
        // Reparent before overwriting name/path: if reparent refuses a parent loop, the node's
        // existing path stays consistent with its actual parent in the tree
        const reparented = this.reparentNode(existing, instance.path, nextParentGuid);
        if (reparented) {
          existing.name = instance.name;
          existing.path = instance.path;
          // reparentNode already aligned parentGuid when it resolved a parent; only set when detached
          if (!existing.parent) existing.parentGuid = nextParentGuid;
          this.recalculateChildPaths(existing);
        }
        this.registerSubtree(existing);
      } else {
        existing.name = instance.name;
        existing.path = instance.path;
        existing.parentGuid = nextParentGuid;
      }
      if (mapped) forgetMapText(existing);

      // Quack: a script gets its line from the file writer, with the path on disk
      if (!isScriptClassName(instance.className)) {
        log.script(`Updated instance: ${instance.path.join("/")}`, "updated");
      }
      return {
        node: existing,
        pathChanged,
        nameChanged,
        parentChanged,
        isNew: false,
        prevPath,
        prevName,
      };
    }

    const node: TreeNode = {
      guid: instance.guid,
      className: instance.className,
      name: instance.name,
      path: instance.path,
      parentGuid: incomingParentGuid,
      source: instance.source,
      children: new Map(),
    };

    this.nodes.set(instance.guid, node);
    this.reparentNode(node, instance.path, incomingParentGuid);
    this.adoptOrphans(node);
    forgetMapText(node);
    this.recalculateChildPaths(node);
    this.registerSubtree(node);

    // Quack: a script gets its line from the file writer, with the path on disk
    if (!isScriptClassName(instance.className)) {
      log.script(`Created instance: ${instance.path.join("/")}`, "created");
    }
    return {
      node,
      pathChanged: false,
      nameChanged: false,
      parentChanged: false,
      isNew: true,
    };
  }

  /**
   * Process a full snapshot from Studio
   */
  public applyFullSnapshot(instances: InstanceData[]): void {
    log.info(`Processing full snapshot: ${instances.length} instances`);
    if (this.journal) this.journal = "all";

    // Clear existing tree
    this.nodes.clear();
    this.pathIndex.clear();
    this.orphansByParentGuid.clear();
    this.root = null;
    this.inconsistency = null;

    // First pass: create all nodes
    for (const instance of instances) {
      const prev = this.nodes.get(instance.guid);
      if (prev) this.removeFromPathIndex(prev);
      const node: TreeNode = {
        guid: instance.guid,
        className: instance.className,
        name: instance.name,
        path: instance.path,
        parentGuid: instance.parentGuid ?? null,
        source: instance.source,
        children: new Map(),
      };
      this.nodes.set(instance.guid, node);
      this.addToPathIndex(node);
      // Guarded: building the text alone (a path join per node, three times) cost ~0.11 s of a
      // ~0.62 s tree build on 262k instances (measured 21/10/26)
      if (config.debugMode) log.debug(`Created node: ${instance.path.join("/")}`);
    }

    // Second pass: build hierarchy
    for (const instance of instances) {
      const node = this.nodes.get(instance.guid);
      if (!node) continue;

      if (instance.path.length === 1) {
        // This is a root service
        if (!this.root) {
          this.root = {
            guid: "root",
            className: "DataModel",
            name: "game",
            path: [],
            parentGuid: null,
            children: new Map(),
          };
          this.nodes.set("root", this.root);
          this.addToPathIndex(this.root);
        }
        this.root.children.set(node.guid, node);
        node.parent = this.root;
        node.parentGuid = this.root.guid;
        if (config.debugMode) log.debug(`Assigned root parent for: ${instance.path.join("/")}`);
      } else {
        const explicitParentGuid = instance.parentGuid ?? null;
        let parent: TreeNode | undefined;

        if (explicitParentGuid) {
          parent = this.nodes.get(explicitParentGuid);
        }

        if (!parent) {
          parent = this.findNodeByPath(instance.path.slice(0, -1));
        }

        if (parent && (parent === node || (node.children.size > 0 && this.wouldCycle(node, parent)))) {
          // Quack: left detached, as a node whose parent is missing
          log.warn(`Tree: the snapshot puts ${this.describe(node)} inside itself; left out`);
        } else if (parent) {
          parent.children.set(node.guid, node);
          node.parent = parent;
          node.parentGuid = parent.guid;
          if (config.debugMode) log.debug(`Assigned parent for: ${instance.path.join("/")}`);
        } else {
          log.warn(`Parent not found for ${instance.path.join("/")}`);
        }
      }
    }

    log.success(`Tree built: ${this.nodes.size} nodes`);
  }

  /**
   * Update child paths iteratively
   */
  private recalculateChildPaths(node: TreeNode): void {
    const queue: TreeNode[] = [...node.children.values()];

    // An index, not shift(): shift moves the whole array each time, quadratic on a wide subtree
    for (let next = 0; next < queue.length; next++) {
      // A subtree never holds more nodes than the tree: past that the walk is going round a loop
      if (next > this.nodes.size) {
        log.warn(`Tree: a parent loop under ${this.describe(node)}; asking Studio for the whole place.`);
        this.inconsistency ??= `a parent loop under ${this.describe(node)}`;
        return;
      }
      const child = queue[next];
      child.path = [...child.parent!.path, child.name];

      for (const grandchild of child.children.values()) {
        queue.push(grandchild);
      }
    }
  }

  public getDescendantScripts(guid: string): TreeNode[] {
    const start = this.nodes.get(guid);
    if (!start) {
      return [];
    }

    const scripts: TreeNode[] = [];
    const stack: TreeNode[] = [...start.children.values()];

    while (stack.length > 0) {
      const node = stack.pop()!;

      if (this.isScriptNode(node)) {
        scripts.push(node);
      }

      for (const child of node.children.values()) {
        stack.push(child);
      }
    }

    return scripts;
  }

  private isScriptNode(node: TreeNode): boolean {
    return (
      node.className === "Script" ||
      node.className === "LocalScript" ||
      node.className === "ModuleScript"
    );
  }

  private pathsEqual(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    return a.every((segment, idx) => segment === b[idx]);
  }

  /**
   * Delete an instance by GUID
   */
  public deleteInstance(guid: string, origin: DeleteOrigin = "studio"): TreeNode | null {
    this.noteChange(guid);
    const node = this.nodes.get(guid);
    if (!node) {
      log.debug(`Delete ignored for missing node: ${guid}`);
      return null;
    }

    // Detach from parent first so no one references this subtree
    if (node.parent) {
      forgetMapText(node.parent);
      node.parent.children.delete(guid);
    }

    // Iterative delete to avoid repeated recursion work on large subtrees
    const stack: TreeNode[] = [node];
    let count = 0;
    while (stack.length > 0) {
      const current = stack.pop()!;
      count++;
      for (const child of current.children.values()) {
        stack.push(child);
      }

      this.removeFromPathIndex(current);
      this.nodes.delete(current.guid);
      this.orphansByParentGuid.delete(current.guid);
      if (current.parentGuid) {
        const waiting = this.orphansByParentGuid.get(current.parentGuid);
        if (waiting) {
          waiting.delete(current.guid);
          if (waiting.size === 0) this.orphansByParentGuid.delete(current.parentGuid);
        }
      }

      // Break references to help GC and prevent accidental reuse
      current.children.clear();
      current.parent = undefined;
    }

    // Quack: a script gets its line from the file writer, with the path on disk. The rest is
    // one line per deleted tree, with who deleted it (util/deleteLog.ts)
    if (!isScriptClassName(node.className)) {
      deleteLog.note(node.path, count, origin);
    }
    return node;
  }

  /**
   * Update script source only
   */
  public updateScriptSource(guid: string, source: string): void {
    this.noteChange(guid);
    const node = this.nodes.get(guid);
    if (node) {
      node.source = source;
      log.debug(`Updated script source: ${node.path.join("/")}`);
    } else {
      log.warn(`Script not found for GUID: ${guid}`);
    }
  }

  /**
   * Get a node by GUID
   */
  public getNode(guid: string): TreeNode | undefined {
    return this.nodes.get(guid);
  }

  /** Every node at this DataModel path (same-name siblings share one), from the path index */
  public nodesAtPath(path: string[]): TreeNode[] {
    const entry = this.pathIndex.get(this.pathKey(path));
    if (!entry) return [];
    return entry instanceof Set ? [...entry] : [entry];
  }

  /**
   * Get all nodes
   */
  public getAllNodes(): Map<string, TreeNode> {
    return this.nodes;
  }

  /**
   * Get all script nodes
   */
  public getScriptNodes(): TreeNode[] {
    return Array.from(this.nodes.values()).filter((node) =>
      this.isScriptNode(node),
    );
  }

  /**
   * Find a node by its path
   */
  private findNodeByPath(path: string[]): TreeNode | undefined {
    const entry = this.pathIndex.get(this.pathKey(path));
    if (!entry) {
      return undefined;
    }

    if (!(entry instanceof Set)) {
      return entry;
    }

    if (entry.size === 0) {
      return undefined;
    }

    if (entry.size === 1) {
      return entry.values().next().value;
    }

    // Ambiguous path (same-name siblings); caller should use parent GUIDs instead
    log.debug(
      `Multiple nodes share path ${path.join("/")}, skipping path lookup`,
    );
    return undefined;
  }

  /**
   * Re-parent a node based on its path. Returns false when refused due to a parent cycle.
   */
  private reparentNode(
    node: TreeNode,
    path: string[],
    parentGuid?: string | null,
  ): boolean {
    // Find new parent (prefer explicit parent GUID when present)
    let parent: TreeNode | undefined;

    if (parentGuid) {
      parent = this.nodes.get(parentGuid);
    }

    if (!parent) {
      if (path.length === 1) {
        // Root service
        if (!this.root) {
          this.root = {
            guid: "root",
            className: "DataModel",
            name: "game",
            path: [],
            parentGuid: null,
            children: new Map(),
          };
          this.nodes.set("root", this.root);
          this.addToPathIndex(this.root);
        }
        parent = this.root;
      } else {
        const parentPath = path.slice(0, -1);
        parent = this.findNodeByPath(parentPath);
      }
    }

    // Quack: a parent inside the node itself would close a loop that every later walk of the
    // subtree goes round forever. The node stays where it was and Studio sends its whole place
    if (parent && this.wouldCycle(node, parent)) {
      this.refuseCycle(node, parent, path);
      return false;
    }

    // Remove from old orphan bucket if it was waiting for a previous parent
    if (node.parentGuid && node.parentGuid !== parentGuid) {
      const oldWaiting = this.orphansByParentGuid.get(node.parentGuid);
      if (oldWaiting) {
        oldWaiting.delete(node.guid);
        if (oldWaiting.size === 0) this.orphansByParentGuid.delete(node.parentGuid);
      }
    }

    // Remove from old parent
    if (node.parent) {
      node.parent.children.delete(node.guid);
    }

    if (parent) {
      parent.children.set(node.guid, node);
      node.parent = parent;
      node.parentGuid = parent.guid;
    } else {
      node.parent = undefined;
      // Quack: the parent has not arrived yet (a batch can list a child before its parent).
      // Wait for it instead of leaving the node detached for good.
      if (parentGuid) {
        let waiting = this.orphansByParentGuid.get(parentGuid);
        if (!waiting) {
          waiting = new Map();
          this.orphansByParentGuid.set(parentGuid, waiting);
        }
        waiting.set(node.guid, node);
      }
      log.debug(`Parent not found for re-parenting: ${path.join("/")}`);
    }
    return true;
  }

  /** Quack: a node just arrived; take in the children that came before it */
  private adoptOrphans(parent: TreeNode): void {
    const waiting = this.orphansByParentGuid.get(parent.guid);
    if (!waiting) return;
    this.orphansByParentGuid.delete(parent.guid);
    for (const child of waiting.values()) {
      if (this.nodes.get(child.guid) !== child || child.parent) continue;
      if (this.wouldCycle(child, parent)) {
        this.refuseCycle(child, parent, child.path);
        continue;
      }
      // Orphans were indexed under their initial paths before recalculateChildPaths moves them
      this.unregisterSubtree(child);
      parent.children.set(child.guid, child);
      child.parent = parent;
      child.parentGuid = parent.guid;
    }
  }

  /**
   * Get tree statistics
   */
  public getStats(): {
    totalNodes: number;
    scriptNodes: number;
    maxDepth: number;
  } {
    let scriptCount = 0;
    let maxDepth = 0;

    for (const node of this.nodes.values()) {
      if (this.isScriptNode(node)) {
        scriptCount += 1;
      }
      const depth = node.path.length;
      if (depth > maxDepth) {
        maxDepth = depth;
      }
    }

    return {
      totalNodes: this.nodes.size,
      scriptNodes: scriptCount,
      maxDepth,
    };
  }
}
