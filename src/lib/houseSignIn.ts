/* Deciding whether a sign-in link is sent, and to whom. Plain code with nothing of Next in it, so it can be tested alone.

   The address typed into the page is only ever used to LOOK UP the server's own list. A link goes to an address
   that is on the list, for that address's own identity, and to nobody else. An address that is not on the list
   gets nothing. The page is told the same thing either way. */

import { makeLinkToken, type Identity } from "./houseAuth";
import { identityOf, type HouseAccounts } from "./houseAccounts";
import { addressKey, identitiesFor, type Env } from "./houseMembers";

/** Where the live site is. A sign-in link points here unless HOUSE_SITE_URL says otherwise. */
export const DEFAULT_SITE = "https://www.salekhventures.com";

/**
 * The address a sign-in link is built on: HOUSE_SITE_URL, or the live site. It must be a plain https address with
 * no path (or http on this machine, for running locally). Anything else is ignored and the live site is used: a
 * mistake in the variable can never turn a sign-in link into a link to somewhere else's page.
 */
export function siteBase(env: Env): string {
  const given = env.HOUSE_SITE_URL?.trim();
  if (!given) return DEFAULT_SITE;
  try {
    const url = new URL(given);
    const local = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
    const plain = (url.pathname === "/" || url.pathname === "") && !url.search && !url.hash && !url.username && !url.password;
    return (url.protocol === "https:" || local) && plain ? url.origin : DEFAULT_SITE;
  } catch {
    return DEFAULT_SITE;
  }
}

export interface LinkLimiter {
  /** true: this address may be sent a link now (and is marked as sent one). false: it had one within the window. */
  allow(address: string, now: number): boolean;
  size(): number;
}

/** One link per address per window (a minute). Bounded: a flood of addresses cannot grow it without end. */
export function createLinkLimiter(windowMs = 60_000, maxTracked = 5000): LinkLimiter {
  const last = new Map<string, number>();
  return {
    allow(address, now) {
      const before = last.get(address);
      if (before !== undefined && now - before < windowMs) return false;
      last.delete(address);
      if (last.size >= maxTracked) last.delete(last.keys().next().value as string); // the oldest goes first
      last.set(address, now);
      return true;
    },
    size: () => last.size,
  };
}

/**
 * What to send, or null for "send nothing". null covers every reason alike: not an address, not on the list, asked
 * within the last minute, sign-in not set up. The caller answers the page identically whichever it was.
 */
export function planSignInLink(typed: unknown, input: { env: Env; now: number; limiter: LinkLimiter; site: string }): { to: string; link: string } | null {
  const address = addressKey(typed);
  if (!address) return null;
  // Counted for every well-formed address, on the list or not, so the limit itself says nothing about who is on it.
  if (!input.limiter.allow(address, input.now)) return null;
  // The first identity is where that person lands: their own tenant.
  const identity = identitiesFor(address, input.env)[0];
  if (!identity) return null;
  const token = makeLinkToken(identity, { env: input.env, now: input.now });
  if (!token) return null;
  return { to: identity.email, link: `${input.site.replace(/\/+$/, "")}/api/house-auth/verify?t=${encodeURIComponent(token)}` };
}

/**
 * The same, with self-serve sign-up. An address on the server's own list gets its link as before. Any other address
 * is put to the owner's house: approved, it gets a link for the one tenant it was attached to; new or still waiting,
 * it becomes (or stays) a PENDING account and gets a link that opens the holding page and nothing else, within the
 * caps the owner's house keeps; revoked, or past a cap, or with the owner's house out of reach, it gets nothing.
 * The typed name goes to the owner as a label. It is never part of who someone is.
 */
export async function planSignIn(typed: { email: unknown; name?: unknown }, input: { env: Env; now: number; limiter: LinkLimiter; site: string; accounts: HouseAccounts | null }): Promise<{ to: string; link: string; role: Identity["role"] } | null> {
  const address = addressKey(typed.email);
  if (!address) return null;
  if (!input.limiter.allow(address, input.now)) return null;
  let identity: Identity | null = identitiesFor(address, input.env)[0] ?? null;
  if (!identity && input.accounts) {
    const name = typeof typed.name === "string" && typed.name.trim() ? typed.name.trim().slice(0, 120) : null;
    const state = await input.accounts.signup(address, name);
    identity = state.send ? identityOf(address, state) : null;
  }
  if (!identity) return null;
  const token = makeLinkToken(identity, { env: input.env, now: input.now });
  if (!token) return null;
  return { to: identity.email, role: identity.role, link: `${input.site.replace(/\/+$/, "")}/api/house-auth/verify?t=${encodeURIComponent(token)}` };
}
