/* Who may sign in to the house, and which runner each tenant's requests go to.
   Both come from the server's environment and never from the repo or the browser.

   HOUSE_MEMBERS   a JSON list, one entry per person per tenant:
                     [{ "email": "...", "tenant": "<slug>", "member": "<their member id in that tenant's database>", "role": "owner" | "client" }]
                   The owner is listed once for each tenant they may open, with the member id they have there.
                   A client is listed for their own tenant only, never for the owner's.
                   A list that cannot be read lets NOBODY in: it never falls back to anything.
   HOUSE_OWNER_TENANT   the owner's own tenant's slug. Default "salekh".
   HOUSE_DESK_TENANT    the slug of the owner's OWN Property room (their sourcing desk), when there is one. It is a
                        tenant like a client's, with its own runner, but it has no client: the owner is the one who
                        decides there. Not set: there is no desk.
   HOUSE_OWNER_EMAIL    used only while HOUSE_MEMBERS is not set at all: the one owner address, on the owner's own
                        tenant, exactly as sign-in worked before there were clients.

   WH_RUNNER_URL, WH_API_TOKEN                 the owner's runner.
   WH_RUNNER_URL_<SLUG>, WH_API_TOKEN_<SLUG>   a client's runner (slug in capitals, anything else as "_").

   Nothing of Next is used here, so it can be tested alone. */

import type { Identity } from "./houseAuth";

export type Env = Record<string, string | undefined>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT = /^[a-z0-9][a-z0-9-]{0,59}$/;
const EMAIL = /^[a-z0-9][a-z0-9._%+'-]*@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

export const ownerTenant = (env: Env): string => (env.HOUSE_OWNER_TENANT && TENANT.test(env.HOUSE_OWNER_TENANT) ? env.HOUSE_OWNER_TENANT : "salekh");

/** The owner's own desk's tenant, or null. Never the owner's own house, and never "pending". */
export const deskTenant = (env: Env): string | null => {
  const slug = env.HOUSE_DESK_TENANT;
  return slug && TENANT.test(slug) && slug !== ownerTenant(env) && slug !== "pending" ? slug : null;
};

/** An address as typed, made comparable: trimmed, lower case. null when it is not an address. */
export function addressKey(email: unknown): string | null {
  if (typeof email !== "string" || email.length > 254) return null;
  const key = email.trim().toLowerCase();
  return EMAIL.test(key) ? key : null;
}

/** The list, by address. Any entry that is wrong makes the whole list empty: a mistake in it must never let anyone in. */
export function parseMembers(env: Env): Map<string, Identity[]> {
  const out = new Map<string, Identity[]>();
  const home = ownerTenant(env);
  const raw = env.HOUSE_MEMBERS;
  if (raw === undefined || raw === "") {
    // Not set at all: the one owner, as before.
    const owner = addressKey(env.HOUSE_OWNER_EMAIL ?? env.CONTACT_TO_EMAIL);
    if (owner) out.set(owner, [{ email: owner, member: null, tenant: home, role: "owner" }]);
    return out;
  }
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!Array.isArray(list) || list.length === 0 || list.length > 200) return out;
  const seen = new Set<string>();
  const built = new Map<string, Identity[]>();
  for (const entry of list as { email?: unknown; tenant?: unknown; member?: unknown; role?: unknown }[]) {
    const email = addressKey(entry?.email);
    const ok = email !== null && typeof entry.tenant === "string" && TENANT.test(entry.tenant)
      // A member id, always, except for the owner on their own tenant, whose runner does not ask who is signed in.
      && ((typeof entry.member === "string" && UUID.test(entry.member)) || (entry.member === null && entry.role === "owner" && entry.tenant === home))
      && (entry.role === "owner" || entry.role === "client")
      // A client belongs to a client's tenant. Nobody but an owner is ever on the owner's own.
      && !(entry.role === "client" && entry.tenant === home) && entry.tenant !== "pending"
      && !seen.has(`${email}|${entry.tenant}`);
    if (!ok) return out; // empty
    seen.add(`${email}|${entry.tenant}`);
    built.set(email as string, [...(built.get(email as string) ?? []), { email: email as string, member: typeof entry.member === "string" ? entry.member.toLowerCase() : null, tenant: entry.tenant as string, role: entry.role as Identity["role"] }]);
  }
  // The owner's own tenant first: that is where the owner lands on signing in.
  for (const [email, ids] of built) out.set(email, [...ids].sort((a, b) => Number(b.tenant === home) - Number(a.tenant === home)));
  return out;
}

/** Everything this address may open. Empty: it is not on the list. */
export function identitiesFor(email: unknown, env: Env): Identity[] {
  const key = addressKey(email);
  return key ? (parseMembers(env).get(key) ?? []) : [];
}

const suffix = (tenant: string) => tenant.toUpperCase().replace(/[^A-Z0-9]/g, "_");

/**
 * The runner for one tenant, or null when it has none. A tenant is NEVER given another tenant's runner: with nothing
 * set for it the answer is null, and a client's tenant whose address or token is the same as the owner's is refused.
 */
export function runnerFor(tenant: string, env: Env): { url: string; token: string } | null {
  if (!TENANT.test(tenant) || tenant === "pending") return null;
  const clean = (url: string | undefined) => (url ? url.trim().replace(/\/+$/, "") : "");
  const owner = { url: clean(env.WH_RUNNER_URL), token: env.WH_API_TOKEN ?? "" };
  if (tenant === ownerTenant(env)) return owner.url && owner.token ? owner : null;
  const mine = { url: clean(env[`WH_RUNNER_URL_${suffix(tenant)}`]), token: env[`WH_API_TOKEN_${suffix(tenant)}`] ?? "" };
  if (!mine.url || !mine.token) return null;
  if (mine.url === owner.url || mine.token === owner.token) return null;
  return mine;
}
