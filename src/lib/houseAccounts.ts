/* Self-serve sign-up: the site's side. The accounts themselves are kept by the OWNER's runner, in the owner's
   database (white-house/runner/src/accounts.ts). This file is how the site's server asks it, with the owner's
   runner token, which never reaches the browser.

   An address that is not on the server's own list (HOUSE_MEMBERS) may ask to sign in. Until the owner approves it,
   it is PENDING: it can be sent a link, and signed in it sees one holding page and reaches no runner at all.
   Approval attaches it to ONE client's tenant as ONE member. Every request a client makes is checked against the
   account as it stands at that moment, so a revoke takes effect at once.

   Nothing of Next is used here, so it can be tested alone, with a faked fetch. */

import type { Identity } from "./houseAuth";
import { ownerTenant, runnerFor, type Env } from "./houseMembers";

export type AccountState =
  | { status: "approved"; tenant: string; member: string }
  | { status: "pending" | "revoked" | "unknown" }
  /** The owner's runner could not be asked. Treated as "no": nobody is let in on a guess. */
  | { status: "unavailable" };

export interface HouseAccounts {
  /** Someone typed this address and asked for a link. What they are, and whether a link may go to that address now. */
  signup(email: string, name: string | null): Promise<AccountState & { send: boolean }>;
  /** The emailed link was opened: the address is theirs. */
  verified(email: string): Promise<void>;
  /** What this address is, right now. */
  lookup(email: string): Promise<AccountState>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT = /^[a-z0-9][a-z0-9-]{0,59}$/;

/** What the owner's runner said, read strictly: anything not exactly as expected is "unavailable". */
function read(body: unknown, env: Env): AccountState {
  const b = body as { status?: unknown; tenant?: unknown; member?: unknown } | null;
  if (b?.status === "pending" || b?.status === "revoked" || b?.status === "unknown") return { status: b.status };
  // An approved account is a client of a client's tenant. Never the owner's own tenant, whatever the record says.
  if (b?.status === "approved" && typeof b.tenant === "string" && TENANT.test(b.tenant) && b.tenant !== ownerTenant(env) && typeof b.member === "string" && UUID.test(b.member)) {
    return { status: "approved", tenant: b.tenant, member: b.member.toLowerCase() };
  }
  return { status: "unavailable" };
}

export function createHouseAccounts(env: Env, doFetch: typeof fetch): HouseAccounts {
  const call = async (path: string, body: unknown): Promise<unknown> => {
    const runner = runnerFor(ownerTenant(env), env);
    if (!runner) return null;
    try {
      const res = await doFetch(`${runner.url}/v1/accounts/${path}`, {
        method: "POST", headers: { authorization: `Bearer ${runner.token}`, "content-type": "application/json" },
        body: JSON.stringify(body), cache: "no-store", signal: AbortSignal.timeout(8000),
      });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  };
  return {
    async signup(email, name) {
      const body = await call("signup", { email, ...(name ? { name } : {}) });
      const state = read(body, env);
      return { ...state, send: state.status !== "unavailable" && (body as { send?: unknown } | null)?.send === true };
    },
    async verified(email) {
      await call("verified", { email });
    },
    lookup: async (email) => read(await call("lookup", { email }), env),
  };
}

/** The identity an account state gives this address: a client of its one tenant, a pending nobody, or nothing. */
export function identityOf(email: string, state: AccountState): Identity | null {
  if (state.status === "approved") return { email, member: state.member, tenant: state.tenant, role: "client" };
  if (state.status === "pending") return { email, member: null, tenant: "pending", role: "pending" };
  return null;
}
