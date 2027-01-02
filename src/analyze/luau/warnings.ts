import { DEPRECATED_ENUM_ITEMS, DEPRECATED_MEMBERS } from "../robloxDeprecated.js";
import { ROBLOX_CLASSES } from "../robloxMembers.js";
import type { Chunk, Expr, Stat } from "./ast.js";
import { GLOBALS } from "./globals.js";
import type { LintFinding } from "./lint.js";
import { valueOf, type NameExpr, type Scopes } from "./scope.js";

/**
 * The linter's warnings: code that runs, and is often a mistake. They are the four selene rules the
 * edit hook still asked selene for (his call, 31/12/26: the last reason to run it), with selene's
 * own meaning, so its allow comments and its counts carry over.
 *
 *   shadowing               a local with the name of one still in sight (a name starting with _ is
 *                           never one)
 *   unbalanced-assignments  `a, b = 1` or `a = 1, 2`: a name left nil, or a value thrown away
 *   unscoped-variables      `x = 1` with no local x: a global, shared by the whole script
 *   deprecated              a member or enum item Roblox marks deprecated, `:connect`, a library
 *                           function Luau kept only for old code, Instance.new's parent
 *
 * A warning never fails a command, stops a commit or counts in the panel: those are for the
 * linter's errors (lint.ts).
 */
export const WARNING_RULES = ["shadowing", "unbalanced-assignments", "unscoped-variables", "deprecated"] as const;

export function warningsOf(chunk: Chunk, scopes: Scopes, extraGlobals?: ReadonlySet<string>): LintFinding[] {
  const found: LintFinding[] = [];
  const report = (at: number, rule: (typeof WARNING_RULES)[number], message: string) => found.push({ at, rule, message });

  const starts = [0];
  for (let i = chunk.src.indexOf("\n"); i >= 0; i = chunk.src.indexOf("\n", i + 1)) starts.push(i + 1);
  const lineOf = (at: number) => {
    let [low, high] = [0, starts.length - 1];
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= at) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
  for (const d of scopes.decls) {
    // a method's own `self` is not a name anyone wrote
    if (!d.hides || d.name.startsWith("_") || d.kind === "self") continue;
    report(d.at, "shadowing", `\`${d.name}\` hides the \`${d.name}\` of line ${lineOf(d.hides.at)}`);
  }

  walk(chunk, {
    stat(s) {
      if (s.kind === "Local") balance(s.names.length, s.values, report);
      else if (s.kind === "Assign") {
        balance(s.targets.length, s.values, report);
        for (const t of s.targets) global(t);
      } else if (s.kind === "CompoundAssign") global(s.target);
      // `function f()` is left alone, as selene does: whole scripts are written that way on purpose
    },
    expr(e) {
      deprecated(e, scopes, report);
    },
  });

  function global(t: Expr): void {
    if (t.kind !== "Name" || scopes.of(t) || t.name.startsWith("_") || GLOBALS.has(t.name) || extraGlobals?.has(t.name)) return;
    report(t.start, "unscoped-variables", `\`${t.name}\` has no \`local\`: it is a global of the whole script`);
  }
  return found.sort((a, b) => a.at - b.at);
}

type Report = (at: number, rule: (typeof WARNING_RULES)[number], message: string) => void;

function balance(names: number, values: Expr[], report: Report): void {
  if (!values.length) return;
  const last = values[values.length - 1];
  if (values.length > names) {
    report(values[names].start, "unbalanced-assignments", `${values.length} values for ${names} name${names === 1 ? "" : "s"}: from here on they are thrown away`);
  } else if (values.length < names && last.kind !== "Vararg" && last.kind !== "Call" && last.kind !== "Nil") {
    // a call or `...` at the end may fill the rest (in parentheses it is one value), and a nil
    // there says it on purpose
    report(values[0].start, "unbalanced-assignments", `${names} names for ${values.length} value${values.length === 1 ? "" : "s"}: the rest are nil`);
  }
}

// ---- deprecated

const LIBRARY: Record<string, string> = {
  "table.foreach": "use a for loop",
  "table.foreachi": "use a for loop",
  "table.getn": "use #t",
};
/** An event's lowercase methods */
const EVENT_METHODS: Record<string, string> = { connect: "Connect", wait: "Wait" };

const inherits = (cls: string | undefined, member: string): string | undefined => {
  for (let c = cls; c && ROBLOX_CLASSES[c]; c = ROBLOX_CLASSES[c][0]) {
    const found = DEPRECATED_MEMBERS[c];
    if (found && Object.hasOwn(found, member)) return found[member];
  }
  return undefined;
};

/** The class of the engine objects a script names without guessing; "" for something under one of them */
function classOf(e: Expr, scopes: Scopes, depth = 0): string | undefined {
  if (depth > 8) return undefined;
  if (e.kind === "Name") {
    const d = scopes.of(e as NameExpr);
    if (!d) return { game: "DataModel", Game: "DataModel", workspace: "Workspace", Workspace: "Workspace", script: "Script" }[e.name];
    const value = valueOf(d);
    // a service kept in a local; any other local could hold anything by now
    return value && service(value, scopes) ? classOf(value, scopes, depth + 1) : undefined;
  }
  const name = service(e, scopes);
  if (name) return name;
  if (e.kind !== "Member") return undefined;
  const on = classOf(e.object, scopes, depth + 1);
  if (on === undefined) return undefined;
  return on === "DataModel" && ROBLOX_CLASSES[e.name.name] ? e.name.name : "";
}

/** `game:GetService("X")`: X */
function service(e: Expr, scopes: Scopes): string | undefined {
  if (e.kind !== "Call" || e.method?.name !== "GetService" || e.args[0]?.kind !== "String") return undefined;
  if (e.callee.kind !== "Name" || e.callee.name !== "game" || scopes.of(e.callee)) return undefined;
  return ROBLOX_CLASSES[e.args[0].value] ? e.args[0].value : undefined;
}

const instead = (name: string) => (name ? `: use ${name}` : "");

function deprecated(e: Expr, scopes: Scopes, report: Report): void {
  if (e.kind === "Call") {
    const method = e.method?.name;
    if (method) {
      const on = classOf(e.callee, scopes);
      if (on === undefined) return;
      if (Object.hasOwn(EVENT_METHODS, method) && e.callee.kind === "Member") report(e.start, "deprecated", `\`:${method}\` is deprecated: use ${EVENT_METHODS[method]}`);
      else {
        const use = inherits(on, method);
        if (use !== undefined) report(e.start, "deprecated", `${on}:${method} is deprecated${instead(use)}`);
      }
      return;
    }
    if (e.callee.kind !== "Member" || e.callee.object.kind !== "Name" || scopes.of(e.callee.object)) return;
    const name = `${e.callee.object.name}.${e.callee.name.name}`;
    if (Object.hasOwn(LIBRARY, name)) report(e.start, "deprecated", `\`${name}\` is deprecated: ${LIBRARY[name]}`);
    else if (name === "Instance.new" && e.args[1] && e.args[1].kind !== "Nil") report(e.args[1].start, "deprecated", "the parent given to Instance.new is deprecated: set Parent last, after the other properties");
    return;
  }
  if (e.kind !== "Member") return;
  const { object, name } = e;
  if (object.kind === "Member" && object.object.kind === "Name" && object.object.name === "Enum" && !scopes.of(object.object)) {
    const items = DEPRECATED_ENUM_ITEMS[object.name.name];
    if (items && Object.hasOwn(items, name.name)) report(e.start, "deprecated", `Enum.${object.name.name}.${name.name} is deprecated${instead(items[name.name])}`);
    return;
  }
  const on = classOf(object, scopes);
  const use = on ? inherits(on, name.name) : undefined;
  if (use !== undefined) report(e.start, "deprecated", `${on}.${name.name} is deprecated${instead(use)}`);
}

// ---- every statement and expression, each once

interface Visitor {
  stat(s: Stat): void;
  expr(e: Expr): void;
}

/** Statements and expressions are the nodes with a `kind`; a table's fields have one of their own */
const FIELDS = new Set(["Item", "Named", "Keyed"]);
const STATS = new Set(["Local", "LocalFunction", "Assign", "CompoundAssign", "CallStat", "If", "While", "Repeat", "NumericFor", "GenericFor", "Do", "Return", "Break", "Continue", "TypeAlias"]);

function walk(node: unknown, v: Visitor): void {
  if (Array.isArray(node)) {
    for (const n of node) walk(n, v);
    return;
  }
  if (!node || typeof node !== "object") return;
  const kind = (node as { kind?: string }).kind;
  // `function a.b()` and a function's value share the kind "Function": only the statement has a target
  if (kind && (STATS.has(kind) || (kind === "Function" && "target" in node))) v.stat(node as Stat);
  else if (kind && !FIELDS.has(kind)) v.expr(node as Expr);
  for (const key in node) {
    const value = (node as Record<string, unknown>)[key];
    if (value && typeof value === "object") walk(value, v);
  }
}
