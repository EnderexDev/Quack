import fs from "node:fs";
import path from "node:path";

/**
 * The place's instance tree as the analyzer sees it. From the sourcemap.json the daemon writes
 * (every instance Studio had at the last sync: 309k in Anime Astral, read in ~0.2 s), else from
 * the sync folder alone (only scripts and the folders that hold them: enough to find modules,
 * never enough to say a child is missing).
 */
export interface TreeNode {
  name: string;
  className: string;
  parent?: TreeNode;
  children: TreeNode[];
  /** Absolute path of the script's file */
  file?: string;
  /** Its children are not all known (a project node Rojo lets keep unknown instances, a $path not on disk, a binary model) */
  open?: boolean;
  /** Lazily built child lookup index for large containers (>8 children) */
  _childIndex?: Map<string, { first: TreeNode; count: number }>;
}

export interface GameTree {
  root: TreeNode;
  /** Every instance is in it (sourcemap); false: only scripts and their folders (sync folder) */
  complete: boolean;
  /** Script file (normalized by fileKey) -> its node */
  byFile: Map<string, TreeNode>;
  /** The sourcemap read, when there was one */
  sourcemap?: string;
  /** Code the project names is not on disk (a package not installed): what fires or listens there is unseen */
  codeMissing?: boolean;
  /** Lazily cached set of every instance name in this tree */
  _allNames?: Set<string>;
}

const EMPTY_CHILDREN: TreeNode[] = Object.freeze([]) as unknown as TreeNode[];

/** Windows paths compare without case */
export const fileKey = (file: string) => {
  const abs = path.resolve(file);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
};

function childIndexOf(node: TreeNode): Map<string, { first: TreeNode; count: number }> {
  let idx = node._childIndex;
  if (!idx) {
    idx = new Map();
    for (const c of node.children) {
      const existing = idx.get(c.name);
      if (existing) existing.count++;
      else idx.set(c.name, { first: c, count: 1 });
    }
    node._childIndex = idx;
  }
  return idx;
}

export function childNamed(node: TreeNode, name: string): TreeNode | undefined {
  if (node.children.length > 8) return childIndexOf(node).get(name)?.first;
  return node.children.find((c) => c.name === name);
}

/** Number of direct children of `node` named `name` (O(1) on large containers via lazy index) */
export function childCount(node: TreeNode, name: string): number {
  if (node.children.length > 8) return childIndexOf(node).get(name)?.count ?? 0;
  let count = 0;
  for (const c of node.children) if (c.name === name) count++;
  return count;
}

/** Every instance name present in the tree, cached on the GameTree for warm runs */
export function treeNames(tree: GameTree): ReadonlySet<string> {
  if (tree._allNames) return tree._allNames;
  const names = new Set<string>();
  const stack: TreeNode[] = [tree.root];
  while (stack.length) {
    const n = stack.pop()!;
    names.add(n.name);
    for (let i = 0; i < n.children.length; i++) stack.push(n.children[i]);
  }
  tree._allNames = names;
  return names;
}

export const isScript = (node: TreeNode) => node.className === "ModuleScript" || node.className === "Script" || node.className === "LocalScript";

export interface SourcemapNode {
  name: string;
  className: string;
  filePaths?: string[];
  children?: SourcemapNode[];
  /** Quack's mark on a node whose children are not all known (a sourcemap built from a project file) */
  _quack?: { open?: boolean; codeMissing?: boolean };
}

export function treeFromSourcemap(json: SourcemapNode, root: string): GameTree {
  const byFile = new Map<string, TreeNode>();
  const build = (n: SourcemapNode, parent?: TreeNode): TreeNode => {
    const rawChildren = n.children;
    const children = rawChildren && rawChildren.length > 0 ? new Array<TreeNode>(rawChildren.length) : EMPTY_CHILDREN;
    const node: TreeNode = { name: n.name, className: n.className, parent, children };
    if (n._quack?.open === true) node.open = true;
    const script = n.filePaths?.find((f) => /\.luau?$/i.test(f));
    if (script) {
      node.file = path.resolve(root, script);
      byFile.set(fileKey(node.file), node);
    }
    if (rawChildren && rawChildren.length > 0) {
      for (let i = 0; i < rawChildren.length; i++) children[i] = build(rawChildren[i], node);
    }
    return node;
  };
  // `quack sourcemap` marks a project whose code is not all on disk (a package not installed, a binary model)
  return { root: build(json), complete: true, byFile, ...(json._quack?.codeMissing === true ? { codeMissing: true } : {}) };
}

const SCRIPT_FILE = /^(.*?)(\.server|\.client)?\.luau?$/i;

/** A script file's instance, as the sync names it (X.server.luau: the Script X), or null for another file */
export function scriptOfFile(fileName: string): { name: string; className: "ModuleScript" | "Script" | "LocalScript" } | null {
  const m = SCRIPT_FILE.exec(fileName);
  if (!m) return null;
  const kind = m[2]?.toLowerCase();
  return { name: m[1], className: kind === ".server" ? "Script" : kind === ".client" ? "LocalScript" : "ModuleScript" };
}

export function treeFromSyncFolder(syncDir: string): GameTree {
  const byFile = new Map<string, TreeNode>();
  const root: TreeNode = { name: "Game", className: "DataModel", children: [] };
  const fill = (dir: string, parent: TreeNode) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // scripts first: a folder named like a script beside it holds that script's children
    for (const e of entries) {
      if (!e.isFile()) continue;
      const script = scriptOfFile(e.name);
      if (!script) continue;
      const node: TreeNode = { ...script, parent, children: [], file: path.join(dir, e.name) };
      parent.children.push(node);
      byFile.set(fileKey(node.file!), node);
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      let node = parent.children.find((c) => c.name === e.name && isScript(c));
      if (!node) {
        node = { name: e.name, className: parent === root ? e.name : "Folder", parent, children: [] };
        parent.children.push(node);
      }
      fill(path.join(dir, e.name), node);
    }
  };
  fill(syncDir, root);
  return { root, complete: false, byFile };
}

/**
 * Puts a script the sync folder no longer has back in a tree read from that folder (the
 * pre-commit check: a script deleted after `git add`, which the commit still holds), with the
 * folders above it, named as treeFromSyncFolder names them
 */
export function addSyncFile(tree: GameTree, syncDir: string, file: string): void {
  if (tree.complete || tree.byFile.has(fileKey(file))) return;
  const rel = path.relative(syncDir, file);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
  const parts = rel.split(/[\\/]/);
  const script = scriptOfFile(parts.pop()!);
  if (!script) return;
  let parent = tree.root;
  for (const name of parts) {
    let next = parent.children.find((c) => c.name === name && (c.className === "Folder" || isScript(c) || parent === tree.root));
    if (!next) {
      next = { name, className: parent === tree.root ? name : "Folder", parent, children: [] };
      parent.children.push(next);
      parent._childIndex = undefined;
    }
    parent = next;
  }
  const node: TreeNode = { ...script, parent, children: [], file: path.resolve(file) };
  parent.children.push(node);
  parent._childIndex = undefined;
  tree._allNames = undefined;
  tree.byFile.set(fileKey(file), node);
}

/** The sourcemap when it is there and readable, else the sync folder */
export function loadTree(root: string, syncDir: string, sourcemap: string): GameTree {
  try {
    const json = JSON.parse(fs.readFileSync(sourcemap, "utf8"));
    if (json && Array.isArray(json.children)) return { ...treeFromSourcemap(json, root), sourcemap };
  } catch {
    // no sourcemap yet (the place never synced here) or one cut mid-write
  }
  return treeFromSyncFolder(syncDir);
}
