/* Sign-in for the private house. A sign-in link is emailed to an address that is
   on the server's own list (HOUSE_MEMBERS, see houseMembers.ts) and to no other,
   and opening it sets a signed, http-only session cookie. No password exists.

   A token says WHO it is for: the address, the member id, the tenant and the
   role are all inside what is signed. Change any of them and the signature no
   longer matches. A link made for one person can only become that person's
   session, and a session names one member of one tenant.

   Needs HOUSE_SESSION_SECRET (32+ characters). Without it nobody can sign in
   and the house stays the public demo.

   This file uses node:crypto and nothing of Next, so it can be tested alone. */

import { createHmac, timingSafeEqual } from "node:crypto";
import { identitiesFor, ownerTenant, type Env } from "./houseMembers";

export const SESSION_COOKIE = "wh_session";
export const SESSION_DAYS = 30;
export const LINK_MINUTES = 15;

/**
 * "owner": Salekh. "client": the one client of a client's tenant, who sees their Property room and nothing else.
 * "pending": someone who signed up and has not been approved. They belong to no tenant and reach no runner.
 */
export type HouseRole = "owner" | "client" | "pending";
/** The tenant a pending account carries: a word that is no tenant's slug and has no runner. */
export const PENDING_TENANT = "pending";

export interface Identity {
  /** The address the link was sent to, lower case. */
  email: string;
  /** The member's id in that tenant's own database. null only for the owner on the owner's own tenant, before the list is set. */
  member: string | null;
  /** The tenant's slug. Which runner a request goes to is decided by this and nothing else. */
  tenant: string;
  role: HouseRole;
}

type Kind = "link" | "session";
export interface TokenOptions { env?: Env; now?: number }

const VERSION = "v2";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT = /^[a-z0-9][a-z0-9-]{0,59}$/;

const secretOf = (env: Env) => {
  const s = env.HOUSE_SESSION_SECRET;
  return s && s.length >= 32 ? s : null;
};

/** Well formed: a real address, a tenant slug, a role, and a member id (which only an owner may lack). */
export function isIdentity(value: unknown): value is Identity {
  const v = value as Identity | null;
  return typeof v === "object" && v !== null
    && typeof v.email === "string" && v.email.length >= 3 && v.email.length <= 254 && v.email === v.email.toLowerCase() && v.email.includes("@")
    && typeof v.tenant === "string" && TENANT.test(v.tenant)
    && (v.role === "owner" || v.role === "client" || v.role === "pending")
    // A pending account names no tenant and no member. Nobody else may carry the pending tenant.
    && (v.role === "pending") === (v.tenant === PENDING_TENANT)
    && ((typeof v.member === "string" && UUID.test(v.member) && v.role !== "pending") || (v.member === null && v.role !== "client"));
}

// The kind is part of what is signed, so a link can never be used as a session.
const mac = (kind: Kind, body: string, key: string) => createHmac("sha256", key).update(`${VERSION}.${kind}.${body}`).digest("base64url");

function make(kind: Kind, identity: Identity, seconds: number, opts: TokenOptions): string | null {
  const key = secretOf(opts.env ?? process.env);
  if (!key || !isIdentity(identity)) return null;
  const expires = Math.floor((opts.now ?? Date.now()) / 1000) + seconds;
  const body = Buffer.from(JSON.stringify({ e: expires, a: identity.email, m: identity.member, t: identity.tenant, r: identity.role })).toString("base64url");
  return `${VERSION}.${body}.${mac(kind, body, key)}`;
}

function check(kind: Kind, token: string | undefined | null, opts: TokenOptions): Identity | null {
  const key = secretOf(opts.env ?? process.env);
  if (!key || typeof token !== "string" || token.length > 2000) return null;
  const [version, body, sig, ...rest] = token.split(".");
  if (version !== VERSION || !body || !sig || rest.length > 0) return null;
  // The signature first, over the bytes as they came. Nothing in the payload is read until it matches.
  const want = Buffer.from(mac(kind, body, key));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  let payload: { e?: unknown; a?: unknown; m?: unknown; t?: unknown; r?: unknown };
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof payload.e !== "number" || !Number.isInteger(payload.e) || payload.e < (opts.now ?? Date.now()) / 1000) return null;
  const identity = { email: payload.a, member: payload.m, tenant: payload.t, role: payload.r };
  return isIdentity(identity) ? identity : null;
}

export const authConfigured = (env: Env = process.env) => secretOf(env) !== null;
/** A link for one person. Opening it can only ever make that person's session. */
export const makeLinkToken = (identity: Identity, opts: TokenOptions = {}) => make("link", identity, LINK_MINUTES * 60, opts);
export const checkLinkToken = (t: string | null | undefined, opts: TokenOptions = {}) => check("link", t, opts);
export const makeSession = (identity: Identity, opts: TokenOptions = {}) => make("session", identity, SESSION_DAYS * 86400, opts);
export const checkSession = (t: string | null | undefined, opts: TokenOptions = {}) => check("session", t, opts);

/**
 * Who this request is, for the live house: on a local dev server the owner on the owner's own tenant, as before;
 * anywhere else, whoever the session cookie names. null: nobody, and the house stays the public demo.
 */
export function mayUseLiveHouse(sessionCookie: string | undefined, opts: TokenOptions = {}): Identity | null {
  const env = opts.env ?? process.env;
  if (env.NODE_ENV === "development") return { email: "", member: null, tenant: ownerTenant(env), role: "owner" };
  return checkSession(sessionCookie, opts);
}

/**
 * The same person on another tenant: only one their own address is listed for, as the member they are there.
 * The list is read again now, so someone taken off it cannot move anywhere. null: not theirs to open.
 */
export function sessionForTenant(current: Identity, tenant: string, env: Env = process.env): Identity | null {
  return identitiesFor(current.email, env).find((i) => i.tenant === tenant) ?? null;
}
