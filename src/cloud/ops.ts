import { downloadPlace, placeVersions, RobloxError, uploadAsset, type RobloxEnv } from "../control/roblox.js";
import { ApprovalBusy, type Approver } from "./approve.js";
import type { CloudPolicy } from "./policy.js";
import { configOps } from "./configs.js";
import { datastoreOps } from "./datastore.js";
import { keyInfoOps } from "./keyinfo.js";
import { luauOps } from "./luau.js";
import { gameServerOps } from "./gameserver.js";
import { ECONOMY_OPS } from "./economy.js";
import { LOCALIZATION_OPS } from "./localization.js";
import { ANALYTICS_OPS } from "./analytics.js";
import { MEMORY_STORE_OPS } from "./memorystore.js";
import { MESSAGING_OPS } from "./messaging.js";
import { OBSERVABILITY_OPS } from "./observability.js";
import { ORDERED_OPS } from "./ordered.js";
import { PLACE_OPS } from "./places.js";
import { RESTRICTION_OPS } from "./restrictions.js";
import { SERVER_OPS } from "./servers.js";

/**
 * Everything Quack does with the Open Cloud key, by name: the hub's /api/cloud runs one of these
 * and nothing else (no raw request: any local program can call the hub, so a free-form proxy
 * would hand it the key's whole power). Each one says whether it writes to Roblox; a write runs
 * only after the user's Accept in Quack's app (approve.ts), unless the user's write policy
 * (policy.ts, Settings) allows or forbids that kind of write, and its `describe` is what the
 * app's popup asks. Uploads are not gated: they make a new asset, never change or delete one, and
 * their log never sends the same file twice.
 */

export interface CloudContext {
  env: RobloxEnv;
  approve: Approver;
  log?: (line: string) => void;
  /** The user's choices in Settings: which writes run with no Accept, which are refused (policy.ts) */
  policy?: Pick<CloudPolicy, "decide" | "note">;
}

export interface CloudOp {
  /** Changes or deletes something on Roblox: asks the user first */
  write: boolean;
  /**
   * The dialog's question, in the user's words: what changes, where. It may read Roblox first
   * (the value now, to show what changes), and `with` pins arguments the write then uses (the
   * version the user saw, so a save in between makes Roblox refuse instead of overwriting it).
   * It may read the game's name, so the user tells the live game from a test copy, and it
   * throws a RobloxError for wrong arguments: no dialog opens for a write that could not run.
   */
  describe?: (args: Record<string, any>, ctx: CloudContext) => Question | Promise<Question>;
  run: (ctx: CloudContext, args: Record<string, any>) => Promise<unknown>;
}

export interface Question {
  title: string;
  text: string;
  with?: Record<string, unknown>;
  /**
   * The kind of write this really is in the user's policy, once the question knows more than the
   * op's name (a script on a server that is not Team Test is "teamCreate": it can save the place,
   * and on PA a save from there was a publish, 17/12/26)
   */
  kind?: string;
}

export class ApprovalRefused extends RobloxError {}
/** The user's Settings forbid this kind of write: refused before anything reached Roblox */
export class WriteForbidden extends RobloxError {}

/** The contexts with a write between its first step and its end (one hub: one context) */
const writing = new WeakSet<CloudContext>();

const OPS: Record<string, CloudOp> = {
  upload: {
    write: false,
    run: (ctx, a) => uploadAsset(ctx.env, { file: a.file, assetType: a.assetType, displayName: a.displayName, description: a.description, userId: a.userId, groupId: a.groupId, force: a.force === true }),
  },
  versions: {
    write: false,
    run: (ctx, a) => placeVersions(ctx.env, { placeId: a.placeId, limit: a.limit, pageToken: a.pageToken }),
  },
  download: {
    write: false,
    run: (ctx, a) => downloadPlace(ctx.env, { placeId: a.placeId, version: a.version, out: a.out }),
  },
  ...datastoreOps,
  ...configOps,
  ...keyInfoOps,
  ...luauOps,
  ...gameServerOps,
  ...ECONOMY_OPS, ...LOCALIZATION_OPS, ...ANALYTICS_OPS,
  ...SERVER_OPS,
  ...MESSAGING_OPS,
  ...MEMORY_STORE_OPS,
  ...ORDERED_OPS,
  ...RESTRICTION_OPS,
  ...OBSERVABILITY_OPS,
  ...PLACE_OPS,
};

/** Adds operations (each phase registers its own); a name is never replaced */
export function registerCloudOps(ops: Record<string, CloudOp>): void {
  for (const [name, op] of Object.entries(ops)) {
    if (OPS[name]) throw new Error(`cloud operation ${name} is registered twice`);
    OPS[name] = op;
  }
}

export function cloudOpNames(): string[] {
  return Object.keys(OPS).sort();
}

export function isWrite(name: string): boolean {
  return OPS[name]?.write === true;
}

/**
 * Runs one named operation. A write follows the user's policy (Settings): Forbid refuses before
 * any work, Allow runs it with no dialog (its question goes to the app's list of allowed writes
 * and the hub's log), Ask waits for the user's Accept and stops on anything but yes.
 */
export async function runCloudOp(ctx: CloudContext, name: string, args: Record<string, any>): Promise<unknown> {
  const op = Object.prototype.hasOwnProperty.call(OPS, name) ? OPS[name] : undefined;
  if (!op) throw new RobloxError(`no cloud operation ${name} (there are: ${cloudOpNames().join(", ")})`);
  if (op.write) {
    // Decided first: a forbidden write never reads Roblox nor builds its question
    let decision = ctx.policy ? await ctx.policy.decide(name, args) : undefined;
    // Whose choice it was: the game's own, or the default every game follows
    const whose = (d: NonNullable<typeof decision>) => (d.own ? `${d.game?.name ?? d.game?.universeId}'s own choice` : "the default for every game");
    const forbid = (d: NonNullable<typeof decision>): never => {
      ctx.log?.(`cloud ${name}: forbidden by the write policy (${d.kind}, ${whose(d)})`);
      throw new WriteForbidden(`${name} is forbidden in Quack's Settings (Cloud writes, ${d.kind}, ${whose(d)}): nothing was sent to Roblox. Only the user changes that choice; do not retry`);
    };
    /**
     * The question named a kind the op's name did not: that kind's choice holds. A Forbid throws;
     * on the Ask path an Allow of the new kind still asks (it only ever gets stricter there)
     */
    const recheck = async (question: Question) => {
      if (!ctx.policy || !question.kind || question.kind === decision?.kind) return;
      decision = await ctx.policy.decide(name, args, question.kind);
      if (decision.mode === "deny") forbid(decision);
    };
    if (decision?.mode === "deny") forbid(decision);
    // No dialog, so no slot: the question is still built (it checks the arguments and pins what the
    // write uses), and the kind it names may turn the Allow into an Ask or a Forbid
    const allowed: Question | undefined = decision?.mode === "allow" ? (op.describe ? await op.describe(args, ctx) : { title: `Quack: ${name}`, text: `Run ${name} on Roblox?` }) : undefined;
    if (allowed) await recheck(allowed);
    if (allowed && decision?.mode === "allow") {
      const question = allowed;
      ctx.log?.(`cloud ${name}: allowed by the write policy with no Accept (${decision.kind}, ${whose(decision)}): ${question.title}\n${question.text}`);
      const entry = ctx.policy!.note({ at: Date.now(), op: name, kind: decision.kind!, own: decision.own, ...(args.universeId !== undefined ? { universeId: String(args.universeId) } : {}), ...(decision.game?.name ? { game: decision.game.name } : {}), title: question.title, text: question.text });
      try {
        const result = await op.run(ctx, { ...args, ...question.with });
        entry.ok = true;
        return result;
      } catch (error) {
        entry.ok = false;
        entry.error = (error as Error).message.slice(0, 500);
        throw error;
      }
    }
    if (decision?.why) ctx.log?.(`cloud ${name}: asks the user (${decision.why})`);
    // One write at a time, the slot taken before any work (no Roblox read, no question built for
    // a write that would be refused), and given back however it ends
    if (writing.has(ctx) || ctx.approve.busy?.()) throw new ApprovalBusy("another write is waiting for the user's answer in Quack's app: ask again once it is answered");
    writing.add(ctx);
    try {
      const question: Question = op.describe ? await op.describe(args, ctx) : { title: `Quack: ${name}`, text: `Run ${name} on Roblox?` };
      await recheck(question);
      ctx.log?.(`cloud ${name}: asking the user (${question.title})`);
      const yes = await ctx.approve({ title: question.title, text: question.text });
      ctx.log?.(`cloud ${name}: ${yes ? "approved" : "refused"}`);
      if (!yes) throw new ApprovalRefused(`the user did not approve ${name} in Quack's app (Refuse, or no answer in time): nothing was changed`);
      return await op.run(ctx, { ...args, ...question.with });
    } finally {
      writing.delete(ctx);
    }
  }
  return op.run(ctx, args);
}
