import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { TreeNode } from "../fs/treeManager.js";
import { FileMapping, writeFileAtomic } from "../fs/fileWriter.js";
import { log } from "../util/log.js";

/** Hoisted collator: same locale ordering as String.prototype.localeCompare, ~10x faster on 261k nodes */
const collator = new Intl.Collator();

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
  /** Remember the last written file's hash and stat so identical writes never re-read 60 MB from disk */
  private lastWritten?: { path: string; hash: string; size: number; mtimeMs: number };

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

    const rootNode = this.findRootNode(nodes);
    const serviceNodes = rootNode
      ? this.sortTreeNodes(rootNode.children.values())
      : this.sortTreeNodes(
          Array.from(nodes.values()).filter((node) => node.path.length === 1),
        );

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

  /**
   * Write sourcemap to file
   */
  public write(
    sourcemap: SourcemapRoot,
    outputPath: string = "sourcemap.json",
  ): void {
    try {
      if (this.placeId) {
        sourcemap._quack = { ...sourcemap._quack, placeId: this.placeId };
      }

      // Ensure destination directory exists
      const dir = path.dirname(outputPath);
      if (dir && dir !== "." && !fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const json = JSON.stringify(sourcemap, null, 2);
      const resolved = path.resolve(outputPath);
      const hash = createHash("sha256").update(json).digest("hex");

      // Skip identical writes so luau-lsp isn't triggered to reindex for nothing:
      // fast path checks our cached hash + file stat without reading 60 MB back into RAM
      let existingStat: fs.Stats | undefined;
      try {
        existingStat = fs.statSync(resolved);
      } catch {
        existingStat = undefined;
      }
      if (
        existingStat &&
        this.lastWritten &&
        this.lastWritten.path === resolved &&
        this.lastWritten.hash === hash &&
        this.lastWritten.size === existingStat.size &&
        this.lastWritten.mtimeMs === existingStat.mtimeMs
      ) {
        return;
      }
      if (
        existingStat &&
        existingStat.size === Buffer.byteLength(json, "utf-8") &&
        fs.readFileSync(resolved, "utf-8") === json
      ) {
        this.lastWritten = { path: resolved, hash, size: existingStat.size, mtimeMs: existingStat.mtimeMs };
        return;
      }

      // Atomic write so luau-lsp, analysis worker, and queue never read a half-written sourcemap
      writeFileAtomic(resolved, json);
      try {
        const st = fs.statSync(resolved);
        this.lastWritten = { path: resolved, hash, size: st.size, mtimeMs: st.mtimeMs };
      } catch {
        this.lastWritten = undefined;
      }
      log.debug(`Sourcemap written to: ${outputPath}`);
    } catch (error) {
      log.error("Failed to write sourcemap:", error);
    }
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
   * Generate and write sourcemap in one call
   */
  public generateAndWrite(
    nodes: Map<string, TreeNode>,
    fileMappings: Map<string, FileMapping>,
    outputPath: string = "sourcemap.json",
  ): void {
    const sourcemap = this.generate(nodes, fileMappings);
    this.write(sourcemap, outputPath);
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
