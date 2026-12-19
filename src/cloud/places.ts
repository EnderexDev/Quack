import { RobloxError } from "../control/roblox.js";
import { cloudRequest, RobloxHttpError } from "./http.js";
import type { CloudOp } from "./ops.js";

/**
 * A place's state on Roblox beyond Studio (read-only, Experimental routes of 14/12/26, from the
 * creator-docs openapi.json read 19/12/26): who is in its Team Create session now, and its
 * content safety (moderation) status. get_place_info adds both as lines; a refusal there never
 * fails the Studio answer.
 */

/** universe.team-create:read: the read-only route (MultiGetUniversesActiveSessionMembers) */
export const TEAM_CREATE_READ_SCOPE = "universe.team-create:read";
/** The per-place route asks a manage scope for a read (legacy develop API) */
export const TEAM_CREATE_PLACE_SCOPE = "legacy-team-collaboration:manage";
export const PLACE_READ_SCOPE = "universe.place:read";

/** A universe or place id for a URL */
function id(raw: unknown, what: string): string {
  const text = typeof raw === "number" ? String(raw) : raw;
  if (typeof text !== "string" || !/^[1-9]\d{0,18}$/.test(text) || !Number.isSafeInteger(Number(text))) throw new RobloxError(`${what} must be a whole number above 0`);
  return text;
}

/** One member of a session, as Roblox names users (SkinnyUserResponse) */
export interface SessionMember {
  id: number;
  name?: string;
  displayName?: string;
}

function members(raw: unknown): SessionMember[] {
  return (Array.isArray(raw) ? raw : [])
    .filter((u: any) => u && typeof u === "object" && (typeof u.id === "number" || typeof u.userId === "number"))
    .map((u: any) => ({ id: typeof u.id === "number" ? u.id : u.userId, ...(typeof u.name === "string" ? { name: u.name } : typeof u.username === "string" ? { name: u.username } : {}), ...(typeof u.displayName === "string" ? { displayName: u.displayName } : {}) }));
}

/** The legacy route's refusals by their code (openapi): not a missing permission */
function teamCreateRefusal(error: unknown, placeId: string): never {
  if (error instanceof RobloxHttpError && error.status === 403 && /disabled|"code"\s*:\s*4\b/i.test(error.message)) {
    throw new RobloxError(`place ${placeId}: Team Create is off for its experience, so no one is in a session`);
  }
  if (error instanceof RobloxHttpError && error.status === 500 && /"code"\s*:\s*6\b|multiple active sessions/i.test(error.message)) {
    throw new RobloxError(`place ${placeId}: Roblox reports more than one active Team Create session and lists none`);
  }
  throw error;
}

export const PLACE_OPS: Record<string, CloudOp> = {
  /** Who is in a place's Team Create session now (the legacy develop route, per place) */
  "teamCreate.placeMembers": {
    write: false,
    run: async (ctx, args) => {
      const placeId = id(args.placeId, "the place id");
      const limit = args.limit === undefined ? 100 : args.limit;
      if (![10, 25, 50, 100].includes(limit)) throw new RobloxError("limit must be 10, 25, 50 or 100");
      const url = new URL(`https://apis.roblox.com/legacy-develop/v1/places/${placeId}/teamcreate/active_session/members`);
      url.searchParams.set("limit", String(limit));
      if (args.cursor !== undefined && args.cursor !== null && args.cursor !== "") {
        if (typeof args.cursor !== "string" || args.cursor.length > 2000 || /[\s\u0000-\u001f]/.test(args.cursor)) throw new RobloxError("cursor must be the nextCursor a page gave");
        url.searchParams.set("cursor", args.cursor);
      }
      try {
        const answer = await cloudRequest(ctx.env, { url: url.toString(), what: `the Team Create session of place ${placeId}`, permission: TEAM_CREATE_PLACE_SCOPE });
        return { placeId, members: members(answer.json?.data), ...(typeof answer.json?.nextPageCursor === "string" && answer.json.nextPageCursor ? { more: true, nextCursor: answer.json.nextPageCursor } : {}) };
      } catch (error) {
        teamCreateRefusal(error, placeId);
      }
    },
  },
  /** Who is in the Team Create sessions of up to 50 experiences (the read-only route); its answer is kept as Roblox sent it too */
  "teamCreate.universeMembers": {
    write: false,
    run: async (ctx, args) => {
      const raw = Array.isArray(args.universeIds) ? args.universeIds : [args.universeId];
      if (!raw.length || raw.length > 50) throw new RobloxError("universeIds holds 1 to 50 experience ids");
      const ids = [...new Set(raw.map((u: unknown) => id(u, "each universe id")))];
      const url = new URL("https://apis.roblox.com/teamcreate/v1/MultiGetUniversesActiveSessionMembers");
      for (const u of ids) url.searchParams.append("ids", u);
      if (args.maxUsers !== undefined) {
        if (typeof args.maxUsers !== "number" || !Number.isInteger(args.maxUsers) || args.maxUsers < 1 || args.maxUsers > 100) throw new RobloxError("maxUsers must be a whole number from 1 to 100");
        url.searchParams.set("maxUsers", String(args.maxUsers));
      }
      const answer = await cloudRequest(ctx.env, { url: url.toString(), what: `the Team Create sessions of experience${ids.length > 1 ? "s" : ""} ${ids.join(", ")}`, permission: TEAM_CREATE_READ_SCOPE });
      return { universeIds: ids, raw: answer.json ?? answer.text };
    },
  },
  /** A place's content safety (moderation) status: the dictionary Roblox exposes, as it came */
  "place.safety": {
    write: false,
    run: async (ctx, args) => {
      const placeId = id(args.placeId, "the place id");
      const answer = await cloudRequest(ctx.env, { url: `https://apis.roblox.com/content-safety/v1/places/${placeId}/safety-status`, what: `the safety status of place ${placeId}`, permission: PLACE_READ_SCOPE });
      const status = answer.json?.placeSafetyStatus;
      return { placeId, status: status && typeof status === "object" ? status : null };
    },
  },
};
