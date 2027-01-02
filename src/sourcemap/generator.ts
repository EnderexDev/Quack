import * as fs from "fs";
import * as path from "path";
import { forgetMapText, type MapText, TreeNode } from "../fs/treeManager.js";
import { FileMapping, writeFileAtomic } from "../fs/fileWriter.js";
import { log } from "../util/log.js";

/** Hoisted collator: same locale ordering as String.prototype.localeCompare, ~10x faster on 261k nodes */
const collator = new Intl.Collator();

/**
 * A subtree whose text is shorter than this is not kept on its own: it is part of its parent's
 * piece, and is made again when something in that piece changes.
 */
const PIECE_CHARS = 32 * 1024;

/**
 * Rojo-compatible sourcemap tree structure
 */
interface SourcemapNode {
  name: string;
  className: string;
  guid?: string;
  filePaths?: string[];
  children?: SourcemapNode[];
}

interface SourcemapRoot {
  name: string;
  className: string;
  children: SourcemapNode[];
  _quack?: Record<string, unknown>;
}

/**
 * Generates Rojo-compatible sourcemap.json for luau-lsp
 */
export class SourcemapGenerator {
  private placeId?: number;
  /** The last file written: its stat, and the pieces it was made of (the same ones again: nothing to write) */
  private lastWritten?: { path: string; pieces: Buffer[]; size: number; mtimeMs: number };
  /** The file each script had in the last text, to find the ones that moved since */
  private mappedFiles: Map<string, string> = new Map();

  constructor() {}

  /**
   * Record the Studio place so every subsequent write stamps `_quack.placeId`,
   * which is what `quack open-studio` reads back.
   */
  public setPlaceId(placeId?: number): void {
    // 0 means the place was never saved to Roblox, so there is nothing to open.
    // if there is no placeId, set it to undefined so we don't accidentally keep an old value.
    this.placeId = placeId && placeId > 0 ? placeId : undefined;
  }

  private sortTreeNodes(nodes: Iterable<TreeNode>): TreeNode[] {
    const arr = Array.from(nodes);
    if (arr.length <= 1) return arr;
    return arr.sort((a, b) => {
      const nameCompare = collator.compare(a.name, b.name);
      if (nameCompare !== 0) return nameCompare;

      const classCompare = collator.compare(a.className, b.className);
      if (classCompare !== 0) return classCompare;

      return collator.compare(a.guid, b.guid);
    });
  }

  private findRootNode(nodes: Map<string, TreeNode>): TreeNode | null {
    const root = nodes.get("root");
    if (root) {
      return root;
    }

    for (const node of nodes.values()) {
      if (node.path.length === 0 && node.className === "DataModel") {
        return node;
      }
    }

    return null;
  }

  /**
   * Generate complete sourcemap from tree and file mappings
   */
  public generate(
    nodes: Map<string, TreeNode>,
    fileMappings: Map<string, FileMapping>,
  ): SourcemapRoot {
    log.debug("Generating sourcemap...");
    log.debug(
      `Total nodes: ${nodes.size}, File mappings: ${fileMappings.size}`,
    );

    const serviceNodes = this.serviceNodes(nodes);

    const visited = new Set<string>();
    const children: SourcemapNode[] = [];
    const cwd = process.cwd();

    for (const serviceNode of serviceNodes) {
      const built = this.buildNodeFromTree(
        serviceNode,
        fileMappings,
        visited,
        cwd,
      );
      if (built) {
        children.push(built);
      }
    }

    const sourcemap: SourcemapRoot = {
      name: "Game",
      className: "DataModel",
      children,
    };

    log.debug(`Sourcemap generated with ${children.length} root services`);
    return sourcemap;
  }

  private serviceNodes(nodes: Map<string, TreeNode>): TreeNode[] {
    const rootNode = this.findRootNode(nodes);
    return this.sortTreeNodes(
      rootNode
        ? rootNode.children.values()
        : Array.from(nodes.values()).filter((node) => node.path.length === 1),
    );
  }

  /**
   * Write the tree's sourcemap. Only the text of what changed since the last write is made again:
   * making all of it cost ~0.75 s of the daemon's one thread on a 347k-instance place, for each
   * Part a builder added (31/12/26). One instance per line, no indentation: 24 MB there, not 91.
   */
  public generateAndWrite(
    nodes: Map<string, TreeNode>,
    fileMappings: Map<string, FileMapping>,
    outputPath: string = "sourcemap.json",
  ): void {
    try {
      const pieces = this.pieces(nodes, fileMappings);

      // Ensure destination directory exists
      const dir = path.dirname(outputPath);
      if (dir && dir !== "." && !fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const resolved = path.resolve(outputPath);

      // Skip identical writes so luau-lsp isn't triggered to reindex for nothing
      const existing = fs.statSync(resolved, { throwIfNoEntry: false });
      const last = this.lastWritten;
      if (
        existing &&
        last &&
        last.path === resolved &&
        last.size === existing.size &&
        last.mtimeMs === existing.mtimeMs &&
        last.pieces.length === pieces.length &&
        last.pieces.every((piece, i) => piece === pieces[i] || piece.equals(pieces[i]))
      ) {
        this.lastWritten = { ...last, pieces };
        return;
      }
      const text = Buffer.concat(pieces);
      if (existing && existing.size === text.length && fs.readFileSync(resolved).equals(text)) {
        this.lastWritten = { path: resolved, pieces, size: existing.size, mtimeMs: existing.mtimeMs };
        return;
      }

      // Atomic write so luau-lsp, analysis worker, and queue never read a half-written sourcemap
      writeFileAtomic(resolved, text);
      const written = fs.statSync(resolved, { throwIfNoEntry: false });
      this.lastWritten = written && { path: resolved, pieces, size: written.size, mtimeMs: written.mtimeMs };
      log.debug(`Sourcemap written to: ${outputPath}`);
    } catch (error) {
      log.error("Failed to write sourcemap:", error);
    }
  }

  /** The file's whole text, in order */
  private pieces(nodes: Map<string, TreeNode>, fileMappings: Map<string, FileMapping>): Buffer[] {
    // A script whose file moved with no change of its own in the tree (a sibling left, and its
    // file lost the suffix; a parent was renamed)
    for (const guid of this.mappedFiles.keys()) {
      if (!fileMappings.has(guid)) {
        this.mappedFiles.delete(guid);
        forgetMapText(nodes.get(guid));
      }
    }
    for (const [guid, { filePath }] of fileMappings) {
      if (this.mappedFiles.get(guid) !== filePath) {
        this.mappedFiles.set(guid, filePath);
        forgetMapText(nodes.get(guid));
      }
    }

    const pieces: Buffer[] = [];
    const flatten = (text: MapText) => {
      for (const part of text.parts) {
        if (Buffer.isBuffer(part)) pieces.push(part);
        else flatten(part);
      }
    };
    let pending = '{"name":"Game","className":"DataModel","children":[';
    const cwd = process.cwd();
    const open = new Set<TreeNode>();
    let first = true;
    for (const service of this.serviceNodes(nodes)) {
      const text = this.textOf(service, fileMappings, cwd, open);
      if (text === null) continue;
      pending += first ? "\n" : ",\n";
      first = false;
      if (typeof text === "string") pending += text;
      else {
        pieces.push(Buffer.from(pending));
        pending = "";
        flatten(text);
      }
    }
    // Last in the file: what reads the stamp reads only the tail
    pending += `]${this.placeId ? `,"_quack":${JSON.stringify({ placeId: this.placeId })}` : ""}}`;
    pieces.push(Buffer.from(pending));
    return pieces;
  }

  /** A node's text: whole when short, else in pieces kept on the node. Null inside itself (a loop). */
  private textOf(
    node: TreeNode,
    fileMappings: Map<string, FileMapping>,
    cwd: string,
    open: Set<TreeNode>,
  ): string | MapText | null {
    if (node.mapText) return node.mapText;
    let pending = `{"name":${JSON.stringify(node.name)},"className":${JSON.stringify(node.className)},"guid":${JSON.stringify(node.guid)}`;
    const mapping = fileMappings.get(node.guid);
    if (mapping) {
      pending += `,"filePaths":[${JSON.stringify(path.relative(cwd, mapping.filePath).replace(/\\/g, "/"))}]`;
    }
    if (node.children.size === 0) return pending + "}";
    if (open.has(node)) {
      log.debug(`Detected cyclic path in sourcemap generation: ${node.path.join("/")}`);
      return null;
    }

    open.add(node);
    const parts: (Buffer | MapText)[] = [];
    let first = true;
    for (const child of this.sortTreeNodes(node.children.values())) {
      const text = this.textOf(child, fileMappings, cwd, open);
      if (text === null) continue;
      pending += first ? ',"children":[\n' : ",\n";
      first = false;
      if (typeof text === "string") {
        pending += text;
        if (pending.length < PIECE_CHARS) continue;
      }
      parts.push(Buffer.from(pending));
      pending = "";
      if (typeof text !== "string") parts.push(text);
    }
    open.delete(node);
    pending += first ? "}" : "]}";
    if (parts.length === 0) return pending;
    parts.push(Buffer.from(pending));
    return (node.mapText = { parts });
  }

  /**
   * Build a SourcemapNode from a TreeNode, recursively including children.
   */
  private buildNodeFromTree(
    node: TreeNode,
    fileMappings: Map<string, FileMapping>,
    visited: Set<string> = new Set(),
    cwd = process.cwd(),
  ): SourcemapNode | null {
    if (visited.has(node.guid)) {
      log.debug(
        `Detected cyclic path in sourcemap generation: ${node.path.join("/")}`,
      );
      return null;
    }
    visited.add(node.guid);

    const result: SourcemapNode = {
      name: node.name,
      className: node.className,
      guid: node.guid,
    };

    const mapping = fileMappings.get(node.guid);
    if (mapping) {
      const relativePath = path.relative(cwd, mapping.filePath);
      result.filePaths = [relativePath.replace(/\\/g, "/")];
    }

    if (node.children.size > 0) {
      const sortedChildren = this.sortTreeNodes(node.children.values());
      const children: SourcemapNode[] = [];
      for (const child of sortedChildren) {
        const built = this.buildNodeFromTree(child, fileMappings, visited, cwd);
        if (built) {
          children.push(built);
        }
      }
      if (children.length > 0) {
        result.children = children;
      }
    }

    return result;
  }

  /**
   * Validate that all paths in sourcemap point to existing files
   */
  public validate(sourcemap: SourcemapRoot): {
    valid: boolean;
    errors: string[];
  } {
    const errors: string[] = [];

    const checkNode = (node: SourcemapNode) => {
      if (node.filePaths) {
        for (const filePath of node.filePaths) {
          const fullPath = path.resolve(process.cwd(), filePath);
          if (!fs.existsSync(fullPath)) {
            errors.push(`Missing file: ${filePath}`);
          }
        }
      }

      if (node.children) {
        for (const child of node.children) {
          checkNode(child);
        }
      }
    };

    for (const child of sourcemap.children) {
      checkNode(child);
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }
}
