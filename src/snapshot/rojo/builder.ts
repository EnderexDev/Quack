import fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { log } from "../../util/log.js";
import {
  classifyScriptFileName,
  isInstanceJsonName,
  isScriptFileName,
  replaceSelfRequires,
  ScriptClassName,
} from "../../util/scriptFile.js";
import type { InstanceData } from "../../ipc/messages.js";
import { normalizeRojoProperty } from "./normalizeProperty.js";

// Attribute a target uses to declare its ref id, as Rojo's syncback writes it.
const REF_ID_ATTRIBUTE = "Rojo_Id";

// Prefix of the attribute a pointer uses, e.g. `Rojo_Target_PrimaryPart`.
const REF_POINTER_PREFIX = "Rojo_Target_";

const INIT_CANDIDATES = [
  "init.lua",
  "init.luau",
  "init.server.lua",
  "init.server.luau",
  "init.client.lua",
  "init.client.luau",
  "init.module.lua",
  "init.module.luau",
] as const;
const INIT_CANDIDATE_SET = new Set<string>(INIT_CANDIDATES);
const LUA_KEYWORDS = new Set([
  "and", "break", "do", "else", "elseif", "end", "false", "for", "function",
  "if", "in", "local", "nil", "not", "or", "repeat", "return", "then",
  "true", "until", "while", "const", "export",
]);
const PATH_COLLATOR = new Intl.Collator();

/**
 * Reads a ref id, which may be written as a bare string or in the fully
 * qualified form. Rojo accepts `BinaryString` here as well as `String`.
 */
function readRefId(value: unknown): string | null {
  if (typeof value === "string") return value.length > 0 ? value : null;

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of ["String", "BinaryString"]) {
      const inner = record[key];
      if (typeof inner === "string" && inner.length > 0) return inner;
    }
  }

  return null;
}

interface RojoProject {
  name: string;
  tree: Record<string, any>;
  globIgnorePaths?: string | string[];
}

export interface RojoSnapshotOptions {
  projectFile?: string;
  cwd?: string;
  destPrefix?: string[];
  /**
   * Read the place's tree, not instances to send: remember each script's file, and mark the
   * nodes whose children the disk does not say all (a `$path` that is not there, a binary model
   * the builder does not read, a node Rojo lets keep unknown instances) instead of failing
   */
  tree?: boolean;
}

export interface LooseBuildOptions {
  /** Directories owned by a project file; their contents are left alone. */
  skipDirs?: Iterable<string>;
  /** Instances a project build already emitted, so folders are not laid over them. */
  existing?: InstanceData[];
}

/**
 * Builds InstanceData[] from a Rojo-style default.project.json (compat layer).
 */
export class RojoSnapshotBuilder {
  private projectFile: string;
  private cwd: string;
  private emittedFolders: Set<string> = new Set();
  private moduleContainers: Set<string> = new Set();
  /**
   * Ids declared with `$id` or `id`, keyed by the path of the node holding them.
   * A path can carry more than one: a project node with a `$path` and the root
   * of the model file it points at both describe the same emitted instance.
   */
  private declaredIds: Map<string, Set<string>> = new Map();
  private destPrefix: string[];
  private ignoreMatchers: RegExp[] = [];
  private treeMode: boolean;
  /** Tree mode: the file each script instance was read from */
  public readonly files = new Map<InstanceData, string>();
  /** Tree mode: the paths (joined by "/") of nodes whose children the disk does not say all */
  public readonly openPaths = new Set<string>();
  /** Tree mode: `$path` targets not on disk (packages not installed) and binary models not read: code the reader never sees */
  public missingTargets = 0;

  constructor(options: RojoSnapshotOptions = {}) {
    this.cwd = path.resolve(options.cwd ?? process.cwd());
    this.projectFile = path.resolve(
      this.cwd,
      options.projectFile ?? "default.project.json",
    );
    this.destPrefix = options.destPrefix ?? [];
    this.treeMode = options.tree === true;
  }

  private noteFile(instance: InstanceData, absPath: string): void {
    if (this.treeMode) this.files.set(instance, absPath);
  }

  private noteOpen(pathSegments: string[]): void {
    if (this.treeMode) this.openPaths.add(pathSegments.join("/"));
  }

  /**
   * Walks a directory with the same file rules as a project `$path`, for source
   * trees that no project file covers. Rojo itself serves nothing here, so this
   * is Quack being deliberately more permissive than Rojo.
   */
  public async buildLoose(
    root: string,
    destPath: string[],
    options: LooseBuildOptions = {},
  ): Promise<InstanceData[]> {
    // No project to read globIgnorePaths from, so the defaults stand alone
    this.prepareIgnoreMatchers({ name: "", tree: {} });

    for (const dir of options.skipDirs ?? []) {
      const rel = path.relative(this.cwd, dir).replace(/\\/g, "/");
      this.ignoreMatchers.push(
        this.globToRegex(rel === "" ? "**" : rel),
        this.globToRegex(rel === "" ? "**" : `${rel}/**`),
      );
    }

    for (const instance of options.existing ?? []) {
      const key = instance.path.join("/");
      if (instance.className === "Folder") {
        this.emittedFolders.add(key);
      } else {
        this.moduleContainers.add(key);
      }
    }

    const results: InstanceData[] = [];
    await this.walkDirectory(root, destPath, results, new Set());

    for (const instance of results) {
      if (instance.source) {
        instance.source = replaceSelfRequires(instance.name, instance.source);
      }
    }

    this.linkRefProperties(results);

    return results;
  }

  public async build(): Promise<InstanceData[]> {
    const project = await this.loadProjectFrom(this.projectFile);
    this.prepareIgnoreMatchers(project);

    const results: InstanceData[] = [];
    const projectDir = path.dirname(this.projectFile);

    const tree = project.tree ?? {};
    const rootChildren = Object.keys(tree).filter((k) => !k.startsWith("$"));
    const hasChildren = rootChildren.length > 0;
    const rootPath = typeof tree.$path === "string" ? tree.$path : null;

    log.debug(`destPrefix: ${this.destPrefix.join("/")}`);

    // If the root of the project tree doesn't have a $className of "DataModel", the Rojo project is not a Place and
    // we cannot guess the root of the emitted tree.
    if (
      (!tree.$className || tree.$className !== "DataModel") &&
      (!this.destPrefix || this.destPrefix.length === 0)
    ) {
      /**
       * Rojo error:
       * Cannot sync a model as a place. Ensure Rojo is serving a project file that has a DataModel at the root of its tree and try again.
       */
      log.error(
        `Cannot build Rojo compatibility snapshot: project file does not have a DataModel root.`,
      );
      log.error(`To fix this, either:`);
      log.error(
        `- Run "quack push" to specify a destination path that is not the root (e.g. "quack push -s . -d Workspace.${project.name || "RojoProject"} --rojo")`,
      );
      log.error(
        `- Make sure the project file has a DataModel root (e.g. "tree": { "$className": "DataModel", ... })`,
      );
      throw new Error(`Cannot build from Rojo project.`);
    }

    if (rootPath) {
      const absRoot = path.resolve(projectDir, rootPath);
      const rootKind = await this.pathKind(absRoot);

      if (!rootKind) {
        throw new Error(`$path target ${absRoot} does not exist.`);
      }

      if (rootKind === "file") {
        if (hasChildren) {
          throw new Error(
            `Root $path target ${absRoot} is a file and cannot define child nodes.`,
          );
        }

        if (!isScriptFileName(path.basename(absRoot))) {
          throw new Error(
            `$path target ${absRoot} must be a .lua or .luau script file.`,
          );
        }

        const { className, scriptName } = classifyScriptFileName(
          path.basename(absRoot),
        );
        const source = this.treeMode ? undefined : await fs.readFile(absRoot, "utf-8");

        // If the root is a file, it becomes the single instance emitted at the destPrefix (or root if no prefix).
        const destPath =
          this.destPrefix.length === 0
            ? [scriptName]
            : this.destPrefix[this.destPrefix.length - 1] === scriptName
              ? [...this.destPrefix]
              : [...this.destPrefix, scriptName];

        this.ensureFolder(destPath.slice(0, -1), results);
        this.moduleContainers.add(destPath.join("/"));
        const rootScript: InstanceData = {
          guid: this.makeGuid(),
          className,
          name: destPath[destPath.length - 1],
          path: destPath,
          source,
        };
        this.noteFile(rootScript, absRoot);
        results.push(rootScript);
      } else {
        await this.walkDirectory(
          absRoot,
          [...this.destPrefix],
          results,
          new Set(rootChildren),
        );
      }
    }

    // Walk any children defined in the root of the project tree (if $path is not a file)
    if (hasChildren) {
      await this.walkTree(tree, [], projectDir, results);
    }

    // Replace @self requires in all emitted sources
    if (!this.treeMode) {
      for (const instance of results) {
        if (instance.source) {
          instance.source = replaceSelfRequires(instance.name, instance.source);
        }
      }
    }

    // Needs the whole tree, since a pointer may name a target emitted later.
    this.linkRefProperties(results);

    // Stable ordering: shallow-first, then lexical for determinism
    const keyed = results.map((instance) => ({ instance, key: instance.path.join("/") }));
    keyed.sort((a, b) => {
      if (a.instance.path.length !== b.instance.path.length) {
        return a.instance.path.length - b.instance.path.length;
      }
      return PATH_COLLATOR.compare(a.key, b.key);
    });
    for (let i = 0; i < keyed.length; i++) results[i] = keyed[i].instance;

    log.debug(`Instances emitted in Rojo compatibility build:`);
    for (const instance of results) {
      log.debug(`- ${instance.path.join("/")} (${instance.className})`);
    }

    if (!this.treeMode) {
      log.success(
        `Rojo compatibility build produced ${results.length} instances`,
      );
    }
    return results;
  }

  private async loadProjectFrom(file: string): Promise<RojoProject> {
    let raw: string;
    try {
      raw = await fs.readFile(file, "utf-8");
    } catch (error) {
      throw new Error(`Rojo compatibility mode requires ${file} (not found).`);
    }

    try {
      const parsed = JSON.parse(raw) as RojoProject;
      if (!parsed || typeof parsed !== "object" || !parsed.tree) {
        throw new Error("Missing tree key");
      }
      return parsed;
    } catch (error) {
      throw new Error(`Failed to parse Rojo project file at ${file}: ${error}`);
    }
  }

  private prepareIgnoreMatchers(project: RojoProject): void {
    const defaults = [
      "**/.git/**",
      "**/.git",
      "**/.github/**",
      "**/sourcemap.json",
      "**/*.lock",
      "**/~$*",
    ];

    const user = Array.isArray(project.globIgnorePaths)
      ? project.globIgnorePaths
      : project.globIgnorePaths
        ? [project.globIgnorePaths]
        : [];

    const patterns = [...defaults, ...user];
    this.ignoreMatchers = patterns.map((p) => this.globToRegex(p));
  }

  private globToRegex(glob: string): RegExp {
    // Split on `**` first so the escape pass cannot break up the wildcards.
    const escapeSegment = (segment: string) =>
      segment
        .replace(/([|\\{}()\[\]^$+.])/g, "\\$1")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]");

    const source = glob
      .split("**")
      .map(escapeSegment)
      .join(".*")
      // `**/` spans zero or more directories, so `**/x.json` has to catch a
      // root-level x.json and not just a nested one.
      .replace(/^\.\*\//, "(?:.*/)?")
      .replace(/\/\.\*\//g, "/(?:.*/)?");

    return new RegExp(`^${source}$`);
  }

  private isIgnored(absPath: string): boolean {
    const rel = path.relative(this.cwd, absPath).replace(/\\/g, "/");
    for (const matcher of this.ignoreMatchers) {
      if (matcher.test(rel)) {
        return true;
      }
    }
    return false;
  }

  private async walkTree(
    node: Record<string, any>,
    parentPath: string[],
    projectDir: string,
    results: InstanceData[],
    prefixed = false,
  ): Promise<void> {
    for (const [name, value] of Object.entries(node)) {
      if (name.startsWith("$")) continue;
      if (typeof value !== "object" || value === null) continue;

      const pathSegments = prefixed
        ? [...parentPath, name]
        : [...this.destPrefix, ...parentPath, name];
      await this.emitNode(name, value, pathSegments, projectDir, results);
    }
  }

  private async parseModelFile(
    filePath: string,
    destPath: string[],
  ): Promise<InstanceData[]> {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf-8");
    } catch (error) {
      throw new Error(`Failed to read .model.json at ${filePath}: ${error}`);
    }

    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Failed to parse .model.json at ${filePath}: ${error}`);
    }

    const results: InstanceData[] = [];
    const name = destPath[destPath.length - 1] || "Model";
    await this.parseModelNode(
      parsed,
      name,
      destPath,
      path.dirname(filePath),
      results,
    );
    return results;
  }

  private async parseModelNode(
    node: any,
    name: string,
    currentPath: string[],
    baseDir: string,
    results: InstanceData[],
  ): Promise<void> {
    if (typeof node !== "object" || node === null) return;

    this.recordDeclaredId(node, currentPath);

    const pathHint = node.$path || node.path;
    // tree mode: a target not on disk, or a file kind not read, leaves this node with unknown contents
    let unread = false;
    if (typeof pathHint === "string") {
      const absPath = path.resolve(baseDir, pathHint);
      const exists = await this.exists(absPath);
      if (!exists) {
        if (!this.treeMode) throw new Error(`$path target ${absPath} does not exist.`);
        unread = true;
        this.missingTargets++;
      }

      const kind = unread ? null : await this.pathKind(absPath);
      if (kind === "file") {
        const fileName = path.basename(absPath);
        if (isInstanceJsonName(fileName)) {
          const modelInstances = await this.parseModelFile(
            absPath,
            currentPath,
          );
          results.push(...modelInstances);
          return;
        } else if (this.isJsonModuleFile(fileName)) {
          const source = await this.readJsonModuleSource(absPath);
          this.moduleContainers.add(currentPath.join("/"));
          const module: InstanceData = {
            guid: this.makeGuid(),
            className: "ModuleScript",
            name,
            path: [...currentPath],
            source,
          };
          this.noteFile(module, absPath);
          results.push(module);
          return;
        } else if (isScriptFileName(fileName)) {
          const { className } = classifyScriptFileName(fileName);
          const source = this.treeMode ? undefined : await fs.readFile(absPath, "utf-8");
          this.moduleContainers.add(currentPath.join("/"));
          const script: InstanceData = {
            guid: this.makeGuid(),
            className,
            name,
            path: [...currentPath],
            ...(source !== undefined ? { source } : {}),
          };
          this.noteFile(script, absPath);
          results.push(script);
          return;
        } else if (!this.treeMode) {
          throw new Error(`Unsupported $path file type: ${absPath}`);
        } else {
          unread = true;
          this.missingTargets++;
        }
      } else if (kind === "dir") {
        await this.walkDirectory(absPath, currentPath, results, new Set());
        return;
      }
    }

    const className =
      node.ClassName || node.className || node.$className || "Folder";

    const rawProperties =
      node.Properties || node.properties || node.$properties;
    const properties: Record<string, any> = {};
    if (rawProperties && typeof rawProperties === "object") {
      for (const [k, v] of Object.entries(rawProperties)) {
        properties[k] = normalizeRojoProperty(v);
      }
    }

    const rawAttributes =
      node.Attributes || node.attributes || node.$attributes;
    const attributes: Record<string, any> = {};
    if (rawAttributes && typeof rawAttributes === "object") {
      for (const [k, v] of Object.entries(rawAttributes)) {
        attributes[k] = normalizeRojoProperty(v);
      }
    }

    const rawTags = node.Tags || node.tags || node.$tags;
    let tags: string[] | undefined = undefined;
    if (Array.isArray(rawTags)) {
      tags = rawTags.map((t) => String(t));
    }

    const instance: InstanceData = {
      guid: this.makeGuid(),
      className,
      name,
      path: [...currentPath],
    };

    if (Object.keys(properties).length > 0) {
      instance.properties = properties;
    }
    if (Object.keys(attributes).length > 0) {
      instance.attributes = attributes;
    }
    if (tags && tags.length > 0) {
      instance.tags = tags;
    }

    this.moduleContainers.add(currentPath.join("/"));
    results.push(instance);
    if (unread) this.noteOpen(currentPath);

    const rawChildren = node.Children || node.children || node.$children;
    if (Array.isArray(rawChildren)) {
      for (let i = 0; i < rawChildren.length; i++) {
        const childNode = rawChildren[i];
        if (typeof childNode === "object" && childNode !== null) {
          const childName =
            childNode.Name ||
            childNode.name ||
            childNode.$name ||
            `Instance${i}`;
          const childPath = [...currentPath, childName];
          await this.parseModelNode(
            childNode,
            childName,
            childPath,
            baseDir,
            results,
          );
        }
      }
    } else if (rawChildren && typeof rawChildren === "object") {
      for (const [childName, childNode] of Object.entries(rawChildren)) {
        if (typeof childNode === "object" && childNode !== null) {
          const childPath = [...currentPath, childName];
          await this.parseModelNode(
            childNode,
            childName,
            childPath,
            baseDir,
            results,
          );
        }
      }
    }
  }

  private async emitNode(
    name: string,
    node: Record<string, any>,
    pathSegments: string[],
    projectDir: string,
    results: InstanceData[],
  ): Promise<void> {
    this.recordDeclaredId(node, pathSegments);

    const className = this.resolveClassName(node, pathSegments);
    const pathHint = typeof node.$path === "string" ? node.$path : undefined;
    const absPath = pathHint ? path.resolve(projectDir, pathHint) : null;
    const definedChildren = new Set(
      Object.keys(node).filter((key) => !key.startsWith("$")),
    );
    const pathKind = absPath ? await this.pathKind(absPath) : null;

    let initScript: {
      fileName: string;
      source?: string;
      className?: ScriptClassName;
      /** The file it was read from */
      file?: string;
    } | null = null;
    let initModelFile: string | null = null;

    // Rojo keeps instances it does not know under a node with no $path (ignoreUnknownInstances
    // defaults to true there, false under a $path), and a $path not on disk says nothing of its contents
    const ignoreUnknown = typeof node.$ignoreUnknownInstances === "boolean" ? node.$ignoreUnknownInstances : !absPath;
    if (ignoreUnknown || (absPath && pathKind === null)) this.noteOpen(pathSegments);
    if (absPath && pathKind === null) this.missingTargets++;

    if (absPath && pathKind === "dir") {
      const modelPath = path.join(absPath, "init.model.json");
      if (await this.exists(modelPath)) {
        initModelFile = modelPath;
      }
      const found = await this.findInit(absPath);
      initScript = found ? { ...found, file: path.join(absPath, found.fileName) } : null;
    } else if (absPath && pathKind === "file") {
      const fileName = path.basename(absPath);
      if (isInstanceJsonName(fileName)) {
        this.ensureFolder(pathSegments.slice(0, -1), results);
        const modelInstances = await this.parseModelFile(absPath, pathSegments);
        if (modelInstances.length > 0) {
          const rootInstance = modelInstances[0];

          if (node.$className) {
            rootInstance.className = node.$className;
          }

          if (node.$properties) {
            const mergedProps = { ...(rootInstance.properties || {}) };
            for (const [k, v] of Object.entries(node.$properties)) {
              mergedProps[k] = normalizeRojoProperty(v);
            }
            rootInstance.properties = mergedProps;
          }

          if (node.$attributes) {
            const mergedAttrs = { ...(rootInstance.attributes || {}) };
            for (const [k, v] of Object.entries(node.$attributes)) {
              mergedAttrs[k] = normalizeRojoProperty(v);
            }
            rootInstance.attributes = mergedAttrs;
          }

          if (node.$tags) {
            const existingTags = new Set(rootInstance.tags || []);
            if (Array.isArray(node.$tags)) {
              for (const tag of node.$tags) {
                existingTags.add(String(tag));
              }
            }
            rootInstance.tags = [...existingTags];
          }

          results.push(...modelInstances);
        }

        await this.walkTree(node, pathSegments, projectDir, results, true);
        return;
      } else if (this.isJsonModuleFile(fileName)) {
        const source = await this.readJsonModuleSource(absPath);
        initScript = { fileName, source, className: "ModuleScript", file: absPath };
      } else if (!isScriptFileName(fileName)) {
        // a binary model (.rbxm), in tree mode: an instance whose contents are not read
        if (!this.treeMode) throw new Error(`$path target ${absPath} is not a .lua/.luau file.`);
        this.noteOpen(pathSegments);
        // a binary model may hold scripts the reader does not see
        this.missingTargets++;
      } else {
        const source = this.treeMode ? undefined : await fs.readFile(absPath, "utf-8");
        initScript = { fileName, source, file: absPath };
      }
    }

    // If there's an init script or an init model file, the folder becomes that instance.
    if (initModelFile) {
      this.ensureFolder(pathSegments.slice(0, -1), results);
      this.moduleContainers.add(pathSegments.join("/"));

      const modelInstances = await this.parseModelFile(
        initModelFile,
        pathSegments,
      );
      if (modelInstances.length > 0) {
        const rootInstance = modelInstances[0];

        if (node.$className) {
          rootInstance.className = node.$className;
        }

        if (node.$properties) {
          const mergedProps = { ...(rootInstance.properties || {}) };
          for (const [k, v] of Object.entries(node.$properties)) {
            mergedProps[k] = normalizeRojoProperty(v);
          }
          rootInstance.properties = mergedProps;
        }

        if (node.$attributes) {
          const mergedAttrs = { ...(rootInstance.attributes || {}) };
          for (const [k, v] of Object.entries(node.$attributes)) {
            mergedAttrs[k] = normalizeRojoProperty(v);
          }
          rootInstance.attributes = mergedAttrs;
        }

        if (node.$tags) {
          const existingTags = new Set(rootInstance.tags || []);
          if (Array.isArray(node.$tags)) {
            for (const tag of node.$tags) {
              existingTags.add(String(tag));
            }
          }
          rootInstance.tags = [...existingTags];
        }

        if (initScript) {
          const scriptClass =
            initScript.className ??
            classifyScriptFileName(initScript.fileName).className;
          rootInstance.className = scriptClass;
          rootInstance.source = initScript.source;
          if (initScript.file) this.noteFile(rootInstance, initScript.file);
        }

        results.push(...modelInstances);
      }
    }

    // If there's an init script, the folder becomes a ModuleScript at the same path.
    else if (initScript) {
      this.ensureFolder(pathSegments.slice(0, -1), results);
      this.moduleContainers.add(pathSegments.join("/"));
      const scriptClass =
        initScript.className ??
        classifyScriptFileName(initScript.fileName).className;
      const instance: InstanceData = {
        guid: this.makeGuid(),
        className: scriptClass,
        name: pathSegments[pathSegments.length - 1],
        path: [...pathSegments],
        source: initScript.source,
      };
      this.applyNodeOverrides(node, instance);
      if (initScript.file) this.noteFile(instance, initScript.file);
      results.push(instance);
    }
    // If no special file (model or script) was found, emit a standard instance.
    else {
      this.ensureFolder(pathSegments.slice(0, -1), results);
      const instance: InstanceData = {
        guid: this.makeGuid(),
        className,
        name,
        path: [...pathSegments],
      };
      this.applyNodeOverrides(node, instance);
      results.push(instance);
      // This instance holds the path: what goes under it asks for no Folder there
      this.emittedFolders.add(pathSegments.join("/"));
    }

    // Recurse into children defined in JSON
    await this.walkTree(node, pathSegments, projectDir, results, true);

    // Walk filesystem for $path mappings
    if (absPath && pathKind === "dir") {
      await this.walkDirectory(absPath, pathSegments, results, definedChildren);
    }
  }

  private resolveClassName(
    node: Record<string, any>,
    pathSegments: string[],
  ): string {
    if (typeof node.$className === "string") {
      return node.$className;
    }
    if (pathSegments.length === 1) {
      // Service root
      return pathSegments[0];
    }
    return "Folder";
  }

  /**
   * Tree mode: what a folder's `.meta.json` files say of the tree. A node that keeps unknown
   * instances (rbxlx-to-rojo writes one for every script with instances under it) has children the
   * disk does not say; `init.meta.json` may also give the folder its class
   */
  private async readMeta(dirPath: string, names: string[], destPath: string[], results: InstanceData[]): Promise<void> {
    for (const name of names) {
      let meta: any;
      try {
        meta = JSON.parse(await fs.readFile(path.join(dirPath, name), "utf-8"));
      } catch {
        continue; // Rojo itself refuses it: nothing to learn from it here
      }
      const own = name === "init.meta.json";
      if (meta?.ignoreUnknownInstances === true) this.noteOpen(own ? destPath : [...destPath, name.slice(0, -".meta.json".length)]);
      if (own && destPath.length > 1 && typeof meta?.className === "string") {
        this.ensureFolder(destPath, results);
        const key = destPath.join("/");
        const node = results.find((i) => i.path.join("/") === key);
        if (node?.className === "Folder") node.className = meta.className;
      }
    }
  }

  private async walkDirectory(
    dirPath: string,
    destPath: string[],
    results: InstanceData[],
    definedChildren: Set<string>,
    skipSubProject = false,
  ): Promise<void> {
    if (this.isIgnored(dirPath)) return;

    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    await this.walkEntries(dirPath, entries, destPath, results, definedChildren, skipSubProject);
    if (this.treeMode) await this.readMeta(dirPath, entries.filter((e) => e.isFile() && e.name.endsWith(".meta.json")).map((e) => e.name), destPath, results);
  }

  private async walkEntries(
    dirPath: string,
    entries: Dirent[],
    destPath: string[],
    results: InstanceData[],
    definedChildren: Set<string>,
    skipSubProject: boolean,
  ): Promise<void> {

    // Pre-index sibling scripts and model files once per directory (avoids O(entries^2) scans)
    let initEntry: typeof entries[number] | undefined;
    let initModelEntry: typeof entries[number] | undefined;
    const scriptByName = new Map<string, typeof entries[number]>();
    const modelFiles = new Set<string>();
    for (const e of entries) {
      if (!e.isFile()) continue;
      if (!initEntry && INIT_CANDIDATE_SET.has(e.name)) initEntry = e;
      if (e.name === "init.model.json") initModelEntry = e;
      else if (e.name.endsWith(".model.json")) modelFiles.add(e.name);
      else if (isScriptFileName(e.name)) {
        const { scriptName } = classifyScriptFileName(e.name);
        if (!scriptByName.has(scriptName)) scriptByName.set(scriptName, e);
      }
    }

    const handledEntries = new Set<string>();
    const key = destPath.join("/");

    if (initModelEntry) {
      handledEntries.add("init.model.json");
      if (!this.moduleContainers.has(key)) {
        this.moduleContainers.add(key);
        this.ensureFolder(destPath.slice(0, -1), results);

        const modelInstances = await this.parseModelFile(
          path.join(dirPath, "init.model.json"),
          destPath,
        );
        if (modelInstances.length > 0) {
          const rootInstance = modelInstances[0];
          if (initEntry) {
            handledEntries.add(initEntry.name);
            const scriptClass = classifyScriptFileName(
              initEntry.name,
            ).className;
            const source = this.treeMode
              ? undefined
              : await fs.readFile(path.join(dirPath, initEntry.name), "utf-8");
            rootInstance.className = scriptClass;
            if (source !== undefined) rootInstance.source = source;
            this.noteFile(rootInstance, path.join(dirPath, initEntry.name));
          }
          results.push(...modelInstances);
        }
      }
    } else if (initEntry) {
      handledEntries.add(initEntry.name);
      if (!this.moduleContainers.has(key)) {
        this.moduleContainers.add(key);
        this.ensureFolder(destPath.slice(0, -1), results);
        const scriptClass = classifyScriptFileName(initEntry.name).className;
        const source = this.treeMode
          ? undefined
          : await fs.readFile(path.join(dirPath, initEntry.name), "utf-8");
        const initInstance: InstanceData = {
          guid: this.makeGuid(),
          className: scriptClass,
          name: destPath[destPath.length - 1] ?? path.basename(dirPath),
          path: [...destPath],
          ...(source !== undefined ? { source } : {}),
        };
        this.noteFile(initInstance, path.join(dirPath, initEntry.name));
        results.push(initInstance);
      }
    } else {
      this.ensureFolder(destPath, results);
    }

    // Sub-project overrides
    const subProjectPath = path.join(dirPath, "default.project.json");
    if (!skipSubProject && (await this.exists(subProjectPath))) {
      const previousIgnore = this.ignoreMatchers;

      const subProject = await this.loadProjectFrom(subProjectPath);
      this.prepareIgnoreMatchers(subProject);
      // a package's own project (`"tree": { "$path": "src" }`, every Wally package): this folder is that path's contents
      const subTree = subProject.tree ?? {};
      const subRoot = typeof subTree.$path === "string" ? path.resolve(dirPath, subTree.$path) : null;
      const subKind = subRoot ? await this.pathKind(subRoot) : null;
      const dropPlaceholderFolder = () => {
        const folderAt = results.findIndex((i) => i.className === "Folder" && i.path.join("/") === key);
        if (folderAt >= 0) {
          results.splice(folderAt, 1);
          this.emittedFolders.delete(key);
        }
      };
      if (subRoot && subKind === "dir") {
        // the Folder this directory got above stands for the path's contents now (an init script there is the instance)
        dropPlaceholderFolder();
        const sameDir = path.resolve(subRoot) === path.resolve(dirPath);
        await this.walkDirectory(
          subRoot,
          destPath,
          results,
          new Set(Object.keys(subTree).filter((k) => !k.startsWith("$"))),
          sameDir,
        );
      } else if (subRoot && subKind === "file") {
        dropPlaceholderFolder();
        const fileName = path.basename(subRoot);
        if (isInstanceJsonName(fileName)) {
          results.push(...(await this.parseModelFile(subRoot, destPath)));
        } else if (this.isJsonModuleFile(fileName)) {
          const source = await this.readJsonModuleSource(subRoot);
          this.moduleContainers.add(key);
          const module: InstanceData = {
            guid: this.makeGuid(),
            className: "ModuleScript",
            name: destPath[destPath.length - 1] ?? path.basename(dirPath),
            path: [...destPath],
            source,
          };
          this.noteFile(module, subRoot);
          results.push(module);
        } else if (isScriptFileName(fileName)) {
          const { className } = classifyScriptFileName(fileName);
          const source = this.treeMode ? undefined : await fs.readFile(subRoot, "utf-8");
          this.moduleContainers.add(key);
          const script: InstanceData = {
            guid: this.makeGuid(),
            className,
            name: destPath[destPath.length - 1] ?? path.basename(dirPath),
            path: [...destPath],
            ...(source !== undefined ? { source } : {}),
          };
          this.noteFile(script, subRoot);
          results.push(script);
        } else {
          this.noteOpen(destPath);
        }
      } else if (subRoot) {
        this.noteOpen(destPath);
      }
      // Preserve $className, $properties, $attributes and $tags declared on the sub-project's root
      const rootNode = results.find((i) => i.path.join("/") === key);
      if (rootNode) {
        if (typeof subTree.$className === "string" && rootNode.className === "Folder") {
          rootNode.className = subTree.$className;
        }
        if (subTree.$properties && typeof subTree.$properties === "object") {
          const props: Record<string, any> = { ...(rootNode.properties ?? {}) };
          for (const [k, v] of Object.entries(subTree.$properties)) props[k] = normalizeRojoProperty(v);
          rootNode.properties = props;
        }
        if (subTree.$attributes && typeof subTree.$attributes === "object") {
          const attrs: Record<string, any> = { ...(rootNode.attributes ?? {}) };
          for (const [k, v] of Object.entries(subTree.$attributes)) attrs[k] = normalizeRojoProperty(v);
          rootNode.attributes = attrs;
        }
        if (Array.isArray(subTree.$tags)) {
          rootNode.tags = subTree.$tags.map((t: unknown) => String(t));
        }
      }
      await this.walkTree(subTree, destPath, dirPath, results, true);

      this.ignoreMatchers = previousIgnore;
      return;
    }

    for (const entry of entries) {
      if (handledEntries.has(entry.name)) continue;
      const fullPath = path.join(dirPath, entry.name);
      if (this.isIgnored(fullPath)) continue;

      // Skip entries explicitly defined in the project tree
      if (definedChildren.has(entry.name)) {
        continue;
      }

      if (
        entry.isFile() &&
        entry.name.endsWith(".model.json") &&
        entry.name !== "init.model.json"
      ) {
        handledEntries.add(entry.name);
        const baseName = entry.name.slice(0, -".model.json".length);
        if (definedChildren.has(baseName)) {
          continue;
        }
        if (this.isOccupied([...destPath, baseName])) {
          continue;
        }

        this.moduleContainers.add([...destPath, baseName].join("/"));
        this.ensureFolder(destPath, results);
        const modelInstances = await this.parseModelFile(fullPath, [
          ...destPath,
          baseName,
        ]);
        if (modelInstances.length > 0) {
          const rootInstance = modelInstances[0];
          const companionScript = scriptByName.get(baseName);
          if (companionScript) {
            handledEntries.add(companionScript.name);
            const scriptClass = classifyScriptFileName(
              companionScript.name,
            ).className;
            const source = this.treeMode
              ? undefined
              : await fs.readFile(
                  path.join(dirPath, companionScript.name),
                  "utf-8",
                );
            rootInstance.className = scriptClass;
            if (source !== undefined) rootInstance.source = source;
            this.noteFile(rootInstance, path.join(dirPath, companionScript.name));
          }
          results.push(...modelInstances);
        }
        continue;
      }

      if (entry.isDirectory()) {
        await this.walkDirectory(
          fullPath,
          [...destPath, entry.name],
          results,
          new Set(),
        );
        continue;
      }

      // Skip init files here (handled earlier)
      if (INIT_CANDIDATE_SET.has(entry.name)) {
        continue;
      }

      if (this.isJsonModuleFile(entry.name)) {
        const baseName = path.parse(entry.name).name;
        if (definedChildren.has(baseName)) {
          continue;
        }
        // A same-named script wins; the JSON is that script's data sibling
        if (scriptByName.has(baseName)) {
          continue;
        }
        if (this.isOccupied([...destPath, baseName])) {
          continue;
        }
        const source = await this.readJsonModuleSource(fullPath);
        this.moduleContainers.add([...destPath, baseName].join("/"));
        this.ensureFolder(destPath, results);
        const jsonModule: InstanceData = {
          guid: this.makeGuid(),
          className: "ModuleScript",
          name: baseName,
          path: [...destPath, baseName],
          source,
        };
        this.noteFile(jsonModule, fullPath);
        results.push(jsonModule);
        continue;
      }

      // tree mode: what Rojo makes of a text or table file (`Version.txt` is a StringValue)
      if (this.treeMode && entry.isFile() && /\.(txt|csv)$/i.test(entry.name)) {
        const baseName = entry.name.replace(/\.(txt|csv)$/i, "");
        if (definedChildren.has(baseName) || this.isOccupied([...destPath, baseName])) continue;
        this.ensureFolder(destPath, results);
        this.moduleContainers.add([...destPath, baseName].join("/"));
        results.push({ guid: this.makeGuid(), className: /\.txt$/i.test(entry.name) ? "StringValue" : "LocalizationTable", name: baseName, path: [...destPath, baseName] });
        continue;
      }

      // tree mode: a binary model in the folder is an instance whose contents are not read
      if (this.treeMode && entry.isFile() && /\.rbxmx?$/i.test(entry.name)) {
        const baseName = entry.name.replace(/\.rbxmx?$/i, "");
        if (definedChildren.has(baseName) || this.isOccupied([...destPath, baseName])) continue;
        this.ensureFolder(destPath, results);
        this.moduleContainers.add([...destPath, baseName].join("/"));
        results.push({ guid: this.makeGuid(), className: "Model", name: baseName, path: [...destPath, baseName] });
        this.noteOpen([...destPath, baseName]);
        // a binary model may hold scripts the reader does not see
        this.missingTargets++;
        continue;
      }

      if (isScriptFileName(entry.name)) {
        const baseName = path.parse(entry.name).name;
        if (definedChildren.has(baseName)) {
          continue;
        }
        const { className, scriptName } = classifyScriptFileName(entry.name);
        if (definedChildren.has(scriptName)) {
          continue;
        }
        // A same-named model file emits this instance and pairs the script itself
        const modelFileName = `${scriptName}.model.json`;
        if (
          modelFiles.has(modelFileName) &&
          !this.isIgnored(path.join(dirPath, modelFileName))
        ) {
          continue;
        }
        if (this.isOccupied([...destPath, scriptName])) {
          continue;
        }
        const source = this.treeMode ? undefined : await fs.readFile(fullPath, "utf-8");
        this.moduleContainers.add([...destPath, scriptName].join("/"));
        this.ensureFolder(destPath, results);
        const script: InstanceData = {
          guid: this.makeGuid(),
          className,
          name: scriptName,
          path: [...destPath, scriptName],
          ...(source !== undefined ? { source } : {}),
        };
        this.noteFile(script, fullPath);
        results.push(script);
      }
    }
  }

  /** True when a non-Folder instance already holds this path. */
  private isOccupied(pathSegments: string[]): boolean {
    return this.moduleContainers.has(pathSegments.join("/"));
  }

  /**
   * Merges a project node's `$properties`, `$attributes` and `$tags` onto the
   * instance it produced. Anything already on the instance came from a model
   * file, which the project node overrides.
   */
  private applyNodeOverrides(
    node: Record<string, any>,
    instance: InstanceData,
  ): void {
    if (node.$properties && typeof node.$properties === "object") {
      const merged = { ...(instance.properties ?? {}) };
      for (const [key, value] of Object.entries(node.$properties)) {
        merged[key] = normalizeRojoProperty(value);
      }
      instance.properties = merged;
    }

    if (node.$attributes && typeof node.$attributes === "object") {
      const merged = { ...(instance.attributes ?? {}) };
      for (const [key, value] of Object.entries(node.$attributes)) {
        merged[key] = normalizeRojoProperty(value);
      }
      instance.attributes = merged;
    }

    if (Array.isArray(node.$tags)) {
      const merged = new Set(instance.tags ?? []);
      for (const tag of node.$tags) {
        merged.add(String(tag));
      }
      instance.tags = [...merged];
    }
  }

  /**
   * Notes an id declared with `$id` in a project file or `id` in a model file.
   * Keyed by path, because a node is turned into an instance further down one of
   * several branches, and the path is what they have in common.
   */
  private recordDeclaredId(node: unknown, pathSegments: string[]): void {
    if (typeof node !== "object" || node === null) return;

    const record = node as Record<string, unknown>;
    // A project file may hold a child literally named "id", so only a string counts.
    const id = record.$id ?? record.id;
    if (typeof id !== "string" || id.length === 0) return;

    const key = pathSegments.join("\u0001");
    let ids = this.declaredIds.get(key);
    if (ids === undefined) {
      ids = new Set();
      this.declaredIds.set(key, ids);
    }
    ids.add(id);
  }

  /**
   * Links up Ref properties to the target instances they point at, using the
   * declared ids and the `Rojo_Target_` attributes. Logs warnings for any
   * pointers that don't resolve to a target.
   *
   * The `properties` of the instances will have Quack-style `Ref` objects.
   *
   * The `Rojo_Target_` attributes and the `Rojo_Id` attribute are removed.
   */
  private linkRefProperties(results: InstanceData[]): void {
    const targetsById = new Map<string, InstanceData>();

    const declare = (id: string | null, instance: InstanceData): void => {
      if (id === null) return;

      const existing = targetsById.get(id);
      if (existing !== undefined) {
        // One node can be described more than once, by a project node and by
        // the root of the model file it points at, so only a collision between
        // two different nodes is worth reporting.
        const collides =
          existing !== instance &&
          existing.path.join("\u0001") !== instance.path.join("\u0001");
        if (collides) {
          log.warn(
            `Duplicate ref id "${id}" on ${existing.path.join("/")} and ${instance.path.join("/")}; keeping the first.`,
          );
        }
        return;
      }

      targetsById.set(id, instance);
    };

    for (const instance of results) {
      const declaredForPath = this.declaredIds.get(
        instance.path.join("\u0001"),
      );
      for (const id of declaredForPath ?? []) {
        declare(id, instance);
      }
      declare(readRefId(instance.attributes?.[REF_ID_ATTRIBUTE]), instance);
    }

    let linked = 0;
    for (const instance of results) {
      if (!instance.attributes) continue;

      for (const [attributeName, attributeValue] of Object.entries(
        instance.attributes,
      )) {
        if (!attributeName.startsWith(REF_POINTER_PREFIX)) continue;

        const propertyName = attributeName.slice(REF_POINTER_PREFIX.length);
        if (propertyName.length === 0) continue;

        const where = `${instance.path.join("/")}.${attributeName}`;

        const id = readRefId(attributeValue);
        if (id === null) {
          log.warn(`${where} is not a string id, so the ref was skipped.`);
          continue;
        }

        const target = targetsById.get(id);
        if (target === undefined) {
          log.warn(`${where} points at unknown id "${id}", so it was skipped.`);
          continue;
        }

        instance.properties ??= {};
        instance.properties[propertyName] = {
          Ref: { guid: target.guid, path: [...target.path] },
        };
        linked += 1;
      }
    }

    // No need to keep the attributes around after linking
    for (const instance of results) {
      if (!instance.attributes) continue;

      for (const attributeName of Object.keys(instance.attributes)) {
        if (
          attributeName === REF_ID_ATTRIBUTE ||
          attributeName.startsWith(REF_POINTER_PREFIX)
        ) {
          delete instance.attributes[attributeName];
        }
      }

      if (Object.keys(instance.attributes).length === 0) {
        delete instance.attributes;
      }
    }

    if (linked > 0) {
      log.debug(
        `Linked ${linked} Ref ${linked === 1 ? "property" : "properties"}`,
      );
    }
  }

  /**
   * Ensure a Folder chain exists for the given path.
   */
  private ensureFolder(pathSegments: string[], results: InstanceData[]): void {
    if (pathSegments.length === 0) return;
    const key = pathSegments.join("/");
    if (this.moduleContainers.has(key)) return;
    if (this.emittedFolders.has(key)) return;
    this.ensureFolder(pathSegments.slice(0, -1), results);
    this.emittedFolders.add(key);
    results.push({
      guid: this.makeGuid(),
      className: "Folder",
      name: pathSegments[pathSegments.length - 1],
      path: [...pathSegments],
    });
  }

  /**
   * Finds an init script (init.lua, init.server.luau, etc.) in a directory.
   * @param dirPath
   * @returns The file name and source of the init script, or null if not found.
   */
  private async findInit(
    dirPath: string,
  ): Promise<{ fileName: string; source?: string } | null> {
    for (const candidate of INIT_CANDIDATES) {
      const full = path.join(dirPath, candidate);
      if (await this.exists(full)) {
        const source = this.treeMode ? undefined : await fs.readFile(full, "utf-8");
        return { fileName: candidate, source };
      }
    }

    return null;
  }

  /**
   * Rojo turns a plain `.json` file into a ModuleScript returning its contents.
   * Project, model, meta and sourcemap files carry their own meaning instead.
   */
  private isJsonModuleFile(fileName: string): boolean {
    if (!fileName.endsWith(".json")) return false;
    if (fileName === "sourcemap.json") return false;
    if (fileName.endsWith(".project.json")) return false;
    if (fileName.endsWith(".model.json")) return false;
    if (fileName.endsWith(".meta.json")) return false;
    return true;
  }

  private async readJsonModuleSource(filePath: string): Promise<string> {
    let parsed: unknown;
    try {
      const raw = await fs.readFile(filePath, "utf-8");
      parsed = JSON.parse(raw) as unknown;
    } catch (error) {
      throw new Error(`Failed to parse JSON module at ${filePath}: ${error}`);
    }

    return `return ${this.jsonToLuau(parsed, 0)}`;
  }

  private jsonToLuau(value: unknown, indent: number): string {
    if (value === null || value === undefined) {
      return "nil";
    }

    switch (typeof value) {
      case "string":
        return this.luauString(value);
      case "number":
      case "boolean":
        return String(value);
      case "object":
        break;
      default:
        return "nil";
    }

    if (Array.isArray(value)) {
      if (value.length === 0) {
        return "{}";
      }

      const indentStr = "\t".repeat(indent);
      const childIndent = "\t".repeat(indent + 1);
      const parts = value.map(
        (entry) => `${childIndent}${this.jsonToLuau(entry, indent + 1)},`,
      );
      return `{
${parts.join("\n")}
${indentStr}}`;
    }

    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      return "{}";
    }

    const indentStr = "\t".repeat(indent);
    const childIndent = "\t".repeat(indent + 1);
    const parts = entries.map(([key, entryValue]) => {
      const formattedKey = this.isLuaIdentifier(key)
        ? key
        : `[${this.luauString(key)}]`;
      return `${childIndent}${formattedKey} = ${this.jsonToLuau(
        entryValue,
        indent + 1,
      )},`;
    });

    return `{
${parts.join("\n")}
${indentStr}}`;
  }

  /** Valid Luau string literal: ASCII control characters use \\u{hex}, never JSON's \\uXXXX */
  private luauString(value: string): string {
    let out = '"';
    for (let i = 0; i < value.length; i++) {
      const ch = value[i];
      const code = value.charCodeAt(i);
      if (ch === "\\") out += "\\\\";
      else if (ch === '"') out += '\\"';
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else if (ch === "\b") out += "\\b";
      else if (ch === "\f") out += "\\f";
      else if (code < 0x20 || code === 0x7f) out += `\\u{${code.toString(16)}}`;
      else out += ch;
    }
    return `${out}"`;
  }

  private isLuaIdentifier(value: string): boolean {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) return false;
    return !LUA_KEYWORDS.has(value);
  }

  private async exists(target: string): Promise<boolean> {
    try {
      await fs.access(target);
      return true;
    } catch {
      return false;
    }
  }

  private async pathKind(target: string): Promise<"file" | "dir" | null> {
    try {
      const stat = await fs.stat(target);
      if (stat.isDirectory()) return "dir";
      if (stat.isFile()) return "file";
      return null;
    } catch {
      return null;
    }
  }

  private makeGuid(): string {
    return randomUUID().replace(/-/g, "");
  }
}
