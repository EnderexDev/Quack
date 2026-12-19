import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { RobloxError, type RobloxEnv } from "../control/roblox.js";
import { lookupGame } from "./gameInfo.js";

/**
 * Which Open Cloud writes run without the user's Accept, which ask (the default) and which are
 * refused (Ender's call, 17/12/26: "pode liberar o run sem Accept nos places de teste, mas além
 * disso queria colocar nas settings para escolher oq permitir sem accept, perguntar apenas ou
 * proibir"). Shaped by his correction the same day: "o ideal é ter o padrão que vale para todo
 * jogo novo, e tbm poder alterar por jogo". So: one choice per kind of write that every game
 * follows (the default), and a list of games, each changing only the kinds it names; a kind a
 * game leaves unset follows the default.
 *
 * - Forbid refuses before anything reaches Roblox (no read, no dialog).
 * - Allow runs the write with no dialog, and the hub keeps it in the list the app shows (and its
 *   log), the whole question text included.
 * - Ask is today's dialog. A kind that makes something that can never be deleted (a badge, a
 *   product, a pass) is never allowed: Allow there reads as Ask.
 *
 * Where it lives: cloud-policy(-dev).json next to the registry, one per flavor (a choice made in
 * Quack Dev never frees a write in the Official). The file is readable, but it carries an HMAC
 * keyed with the Open Cloud key, which only the hub decrypts, so a file written or changed by
 * anyone else fails the check, and a file that fails it (or is missing, or was signed with
 * another key) is the default: everything asks. Only the app saves it: POST /api/cloud-policy
 * needs the app's approval token, like an approval's answer.
 *
 * A game is known by its universe: a write's target is its `universeId` argument, and an Allow
 * for a write that names a place too holds only when Roblox says that place belongs to that
 * universe (a game's universe with another game's place gets the dialog).
 */

export type Mode = "allow" | "ask" | "deny";
export const MODES: readonly Mode[] = ["allow", "ask", "deny"];

export interface WriteKind {
  id: string;
  /** Makes something Roblox never deletes: Allow is not offered */
  permanent?: boolean;
  /** The cloud operations of this kind (ops.ts names) */
  ops: readonly string[];
}

/** Every write op has exactly one kind (policy.test.ts fails on a write op left out) */
export const WRITE_KINDS: readonly WriteKind[] = [
  { id: "luau", ops: ["luauRun", "gameServerRun"] },
  { id: "teamCreate", ops: ["gameServerJoinTeamCreate", "gameServerStopTeamCreate"] },
  { id: "datastore", ops: ["dsSet", "dsIncrement", "dsDelete", "leaderboardCreate", "leaderboardUpdate", "leaderboardIncrement", "leaderboardDelete"] },
  { id: "memorystore", ops: ["sortedMapCreate", "sortedMapUpdate", "sortedMapDelete", "hashMapCreate", "hashMapUpdate", "hashMapDelete", "queueRead", "queueAdd", "queueDiscard", "memoryStoreFlush"] },
  { id: "messaging", ops: ["messagePublish"] },
  { id: "servers", ops: ["serversRestart"] },
  { id: "config", ops: ["configPublish"] },
  { id: "universe", ops: ["universeUpdate"] },
  { id: "bans", ops: ["banUpdate"] },
  { id: "localization", ops: ["loc.push", "loc.delete", "loc.translate", "loc.setLangs"] },
  { id: "economy", permanent: true, ops: ["product.create", "product.update", "gamepass.create", "gamepass.update", "badge.create", "badge.icon"] },
];

const KIND_OF = new Map<string, WriteKind>(WRITE_KINDS.flatMap((k) => k.ops.map((op) => [op, k] as const)));

export function kindOf(op: string): WriteKind | undefined {
  return KIND_OF.get(op);
}

/** A game with its own choices: the kinds it names, the rest follows the default */
export interface GameRules {
  universeId: string;
  placeId?: string;
  name?: string;
  rules: { [kind: string]: Mode };
}

export interface Policy {
  /** Every kind, the choice a game with nothing of its own follows */
  defaults: { [kind: string]: Mode };
  games: GameRules[];
}

/** Everything asks, every game; nothing is freed until the user chooses it in the app */
export function defaultPolicy(): Policy {
  const defaults: Policy["defaults"] = {};
  for (const kind of WRITE_KINDS) defaults[kind.id] = "ask";
  return { defaults, games: [] };
}

export type PolicyState = "default" | "saved" | "unsigned" | "nokey";

interface PolicyFile {
  v: 2;
  savedAt: string;
  policy: Policy;
  /** HMAC-SHA256 of the policy's JSON, keyed from the Open Cloud key */
  sig: string;
}

export interface Decision {
  mode: Mode;
  kind?: string;
  /** True when the choice is the game's own, false when it is the default */
  own: boolean;
  game?: GameRules;
  /** Why an Allow became Ask, for the log */
  why?: string;
}

export interface AllowedWrite {
  at: number;
  op: string;
  kind: string;
  own: boolean;
  universeId?: string;
  game?: string;
  title: string;
  text: string;
  ok?: boolean;
  error?: string;
}

const RECENT_MAX = 50;
const GAMES_MAX = 50;
const FILE_MAX = 256 * 1024;
const NAME_MAX = 100;

const keyFrom = (apiKey: string) => createHash("sha256").update(`quack-cloud-policy-v2|${apiKey}`, "utf8").digest();
const sign = (apiKey: string, policy: Policy) => createHmac("sha256", keyFrom(apiKey)).update(JSON.stringify(policy), "utf8").digest("hex");

function idText(raw: unknown): string | undefined {
  const s = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  return /^[1-9]\d{0,19}$/.test(s) ? s : undefined;
}

const cleanName = (raw: unknown) => (typeof raw === "string" ? raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, NAME_MAX) || undefined : undefined);

/** A kind's mode as given, or undefined; a permanent kind never Allow */
function cleanMode(kind: WriteKind, raw: unknown): Mode | undefined {
  if (!MODES.includes(raw as Mode)) return undefined;
  return kind.permanent && raw === "allow" ? "ask" : (raw as Mode);
}

/** A policy as the app sent it (or the file holds it): unknown kinds dropped, every default present, permanent kinds never Allow */
export function cleanPolicy(raw: unknown): Policy {
  const input = raw && typeof raw === "object" ? (raw as Record<string, any>) : {};
  const out = defaultPolicy();
  const defaults = input.defaults && typeof input.defaults === "object" ? input.defaults : {};
  for (const kind of WRITE_KINDS) {
    const mode = cleanMode(kind, defaults[kind.id]);
    if (mode) out.defaults[kind.id] = mode;
  }
  const seen = new Set<string>();
  for (const g of Array.isArray(input.games) ? input.games.slice(0, GAMES_MAX) : []) {
    const universeId = idText(g?.universeId);
    if (!universeId || seen.has(universeId)) continue;
    seen.add(universeId);
    const placeId = idText(g?.placeId);
    const name = cleanName(g?.name);
    const rules: GameRules["rules"] = {};
    const given = g?.rules && typeof g.rules === "object" ? g.rules : {};
    for (const kind of WRITE_KINDS) {
      const mode = cleanMode(kind, given[kind.id]);
      if (mode) rules[kind.id] = mode;
    }
    out.games.push({ universeId, ...(placeId ? { placeId } : {}), ...(name ? { name } : {}), rules });
  }
  return out;
}

export interface CloudPolicyOptions {
  file: string;
  env: Pick<RobloxEnv, "fetch" | "apiKey" | "now">;
  log?: (line: string) => void;
}

export class CloudPolicy {
  private readonly recentWrites: AllowedWrite[] = [];
  /** A place's universe, as Roblox said it (public API, no key) */
  private readonly placeUniverse = new Map<string, string>();

  constructor(private readonly options: CloudPolicyOptions) {}

  get file(): string {
    return this.options.file;
  }

  /** The policy in force: the saved one when its signature checks with the key the hub has now */
  async load(): Promise<{ policy: Policy; state: PolicyState; savedAt?: string }> {
    let saved: PolicyFile | undefined;
    try {
      // A file far bigger than any policy is not read past the limit: nobody but the hub writes one
      const text = readCapped(this.options.file, FILE_MAX);
      if (text === undefined) return { policy: defaultPolicy(), state: "unsigned" };
      const parsed = JSON.parse(text);
      if (parsed?.v === 2 && typeof parsed.sig === "string" && parsed.policy) saved = parsed;
      else return { policy: defaultPolicy(), state: "unsigned" };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { policy: defaultPolicy(), state: "default" };
      return { policy: defaultPolicy(), state: "unsigned" };
    }
    const apiKey = await this.apiKey();
    if (!apiKey) return { policy: defaultPolicy(), state: "nokey" };
    // The signature covers the policy as saved (JSON keeps the key order it was written in); it is
    // cleaned only after, so a kind added by a later version gets its default instead of voiding the rest
    const want = Buffer.from(sign(apiKey, saved!.policy), "hex");
    const got = Buffer.from(/^[0-9a-f]{64}$/i.test(saved!.sig) ? saved!.sig : "", "hex");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return { policy: defaultPolicy(), state: "unsigned" };
    const savedAt = typeof saved!.savedAt === "string" && !Number.isNaN(Date.parse(saved!.savedAt)) ? saved!.savedAt : undefined;
    return { policy: cleanPolicy(saved!.policy), state: "saved", ...(savedAt ? { savedAt } : {}) };
  }

  private async apiKey(): Promise<string | undefined> {
    try {
      return (await this.options.env.apiKey?.()) || undefined;
    } catch {
      return undefined;
    }
  }

  /** The app's save (the hub checked its token): games given by place get their universe from Roblox */
  async save(raw: unknown): Promise<Policy> {
    const apiKey = await this.apiKey();
    if (!apiKey) throw new RobloxError("save the Open Cloud key first: the write policy is signed with it");
    const input = raw && typeof raw === "object" ? (raw as Record<string, any>) : {};
    const games: unknown[] = Array.isArray(input.games) ? input.games : [];
    if (games.length > GAMES_MAX) throw new RobloxError(`at most ${GAMES_MAX} games`);
    const resolved: GameRules[] = [];
    for (const g of games as Record<string, any>[]) {
      const placeId = idText(g?.placeId);
      let universeId = idText(g?.universeId);
      let name = cleanName(g?.name);
      if (placeId) {
        const found = await lookupGame(this.options.env, placeId);
        if (found.state === "offline") throw new RobloxError(`Roblox could not be asked which game place ${placeId} is: try again in a moment`);
        if (found.state !== "found" || !found.universeId) throw new RobloxError(`Roblox does not know place ${placeId}`);
        if (universeId && universeId !== found.universeId) throw new RobloxError(`place ${placeId} belongs to universe ${found.universeId}, not ${universeId}`);
        universeId = found.universeId;
        this.placeUniverse.set(placeId, universeId);
        name ??= cleanName(found.name);
      }
      if (!universeId) throw new RobloxError(`game ${JSON.stringify(g?.placeId ?? g?.universeId ?? null)}: give a place id or a universe id (digits)`);
      resolved.push({ universeId, ...(placeId ? { placeId } : {}), ...(name ? { name } : {}), rules: g?.rules });
    }
    const policy = cleanPolicy({ ...input, games: resolved });
    const record: PolicyFile = { v: 2, savedAt: new Date(this.options.env.now()).toISOString(), policy, sig: sign(apiKey, policy) };
    writeAtomic(this.options.file, `${JSON.stringify(record, null, 2)}\n`);
    const describeGame = (g: GameRules) => `${g.name ?? g.universeId} (${Object.entries(g.rules).map(([k, m]) => `${k} ${m}`).join(", ") || "all default"})`;
    this.options.log?.(`Cloud write policy saved in the app: default ${WRITE_KINDS.map((k) => `${k.id} ${policy.defaults[k.id]}`).join(", ")}; ${policy.games.length} game(s) with their own choices${policy.games.length ? `: ${policy.games.map(describeGame).join("; ")}` : ""}`);
    return policy;
  }

  /** The universe a place belongs to, from Roblox's public API; undefined when Roblox does not say */
  async universeOf(placeId: string): Promise<string | undefined> {
    const known = this.placeUniverse.get(placeId);
    if (known) return known;
    try {
      const response = await this.options.env.fetch(`https://apis.roblox.com/universes/v1/places/${placeId}/universe`, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) return undefined;
      const universeId = idText((await response.json() as any)?.universeId);
      if (universeId) {
        if (this.placeUniverse.size >= 500) this.placeUniverse.clear();
        this.placeUniverse.set(placeId, universeId);
      }
      return universeId;
    } catch {
      return undefined;
    }
  }

  /**
   * What the policy says of one write. Forbid is decided from the saved choices alone (no call to
   * Roblox); an Allow with a place checks the place belongs to the universe named.
   */
  async decide(op: string, args: Record<string, any>, kindId?: string): Promise<Decision> {
    // A kind the question named (ops.ts Question.kind) wins over the op's own; an unknown one asks
    const kind = kindId ? WRITE_KINDS.find((k) => k.id === kindId) : kindOf(op);
    if (!kind) return { mode: "ask", own: false, why: "a write with no kind in the policy" };
    const { policy } = await this.load();
    const universeId = idText(args?.universeId);
    const game = universeId ? policy.games.find((g) => g.universeId === universeId) : undefined;
    const own = game?.rules[kind.id];
    let mode = own ?? policy.defaults[kind.id] ?? "ask";
    if (kind.permanent && mode === "allow") mode = "ask";
    const base = { kind: kind.id, own: own !== undefined, ...(game ? { game } : {}) };
    if (mode !== "allow") return { mode, ...base };
    if (!universeId) return { mode: "ask", ...base, why: "the write names no universe" };
    if (args?.placeId !== undefined && args?.placeId !== null) {
      const placeId = idText(args.placeId);
      const owner = placeId ? await this.universeOf(placeId) : undefined;
      if (owner !== universeId) return { mode: "ask", ...base, why: `place ${String(args.placeId)} is not known to belong to universe ${universeId}` };
    }
    return { mode: "allow", ...base };
  }

  /** A write the policy let through, kept for the app (newest last) */
  note(entry: AllowedWrite): AllowedWrite {
    // The whole text, as the dialog would have shown it: what ran is never cut
    const kept = { ...entry };
    this.recentWrites.push(kept);
    if (this.recentWrites.length > RECENT_MAX) this.recentWrites.splice(0, this.recentWrites.length - RECENT_MAX);
    return kept;
  }

  recent(): AllowedWrite[] {
    return this.recentWrites.slice();
  }

  /** GET /api/cloud-policy: what the app's Settings show */
  async view() {
    const { policy, state, savedAt } = await this.load();
    return {
      policy,
      state,
      ...(savedAt ? { savedAt } : {}),
      kinds: WRITE_KINDS.map((k) => ({ id: k.id, ops: k.ops, ...(k.permanent ? { permanent: true } : {}) })),
      recent: this.recent().reverse(),
    };
  }
}

/** The file's text, or undefined when it holds more than `max` bytes (one descriptor: no swap between the size and the read) */
function readCapped(file: string, max: number): string | undefined {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(max + 1);
    const n = fs.readSync(fd, buffer, 0, max + 1, 0);
    return n > max ? undefined : buffer.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, text, { flag: "wx" });
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}
