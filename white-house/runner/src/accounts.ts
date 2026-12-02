import { createHash } from "node:crypto";
import { isUuid, lock, type Db, type Tx } from "./control/db.js";
import { emitEvent } from "./control/events.js";
import { propertyFloor } from "./property/common.js";

/**
 * Self-serve sign-up to the house, kept in the OWNER's database. The site's server is the only caller.
 *
 * Anyone may type an address into the sign-in page. An address that is not known becomes a PENDING account: it can
 * be sent a link (so the address can be shown to be theirs) and, signed in, sees one holding page and nothing else.
 * The owner then approves it by attaching it to ONE client's tenant as ONE member there, or leaves it, or revokes
 * it. The site's proxy looks the account up on every request a client makes, so a revoke takes effect at once.
 *
 *   - who someone is, is the address the link was sent to. The typed name is a label for the owner and decides nothing
 *   - an account is approved only after its link has been opened (the address is theirs)
 *   - an approved account is always a client of one tenant: it can never be made an owner, or attached to two
 *   - caps: so many links per address per day, and so many NEW accounts per day in all, so the form cannot be used
 *     to send mail to strangers again and again. Past a cap the answer has the same shape and nothing is sent
 *   - no address and no name is ever in an event
 *
 * A client's own runner has none of this: every route answers 404 there.
 */

export const MAX_LINKS_PER_ADDRESS_PER_DAY = 3;
export const MAX_NEW_ACCOUNTS_PER_DAY = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
const EMAIL = /^[a-z0-9][a-z0-9._%+'-]*@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const TENANT = /^[a-z0-9][a-z0-9-]{0,59}$/;

export type AccountAnswer<T> = ({ status: 200 } & T) | { status: 404 } | { status: 409 | 422; reason: string };
export interface AccountView { id: string; email: string; name: string | null; status: string; verified: boolean; tenant: string | null; member: string | null; askedAt: string; decidedAt: string | null }

const keyOf = (email: unknown): string | null => {
  if (typeof email !== "string" || email.length > 254) return null;
  const key = email.trim().toLowerCase();
  return EMAIL.test(key) ? key : null;
};
const view = (r: any): AccountView => ({
  id: r.account_id, email: r.email, name: r.typed_name ?? null, status: r.status, verified: r.verified_at !== null, tenant: r.to_tenant ?? null, member: r.to_member ?? null,
  askedAt: (r.created_at as Date).toISOString(), decidedAt: r.decided_at ? (r.decided_at as Date).toISOString() : null,
});

export function createAccounts(deps: { db: Db; tenantId: string; clock: () => Date; ownerId: () => Promise<string | null>; changed: () => void }) {
  const { db, tenantId } = deps;
  /** Only in the owner's house: a tenant with a Property floor is a client's, and has no accounts. */
  const inHouse = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T | { status: 404 }> => db.tx(tenantId, async (tx) => ((await propertyFloor(tx)) ? { status: 404 as const } : fn(tx)));
  const note = (tx: Tx, reasonCode: string, summary: string) => emitEvent(tx, { tenantId, type: "stage", reasonCode, summary, now: deps.clock() });

  /** Someone asked for a sign-in link. Says what they are, and whether a link may be sent to that address now. */
  async function signup(body: unknown): Promise<AccountAnswer<{ result: { status: string; send: boolean; tenant?: string; member?: string } }>> {
    const { email, name } = (body ?? {}) as { email?: unknown; name?: unknown };
    const key = keyOf(email);
    if (!key) return { status: 422, reason: "email must be an email address" };
    const typed = typeof name === "string" && name.trim() ? name.trim().replace(/\s+/g, " ").slice(0, 120) : null;
    const now = deps.clock();
    const hash = createHash("sha256").update(key).digest("hex");
    return inHouse(async (tx) => {
      await lock(tx, "house-signup", tenantId);
      const since = new Date(now.getTime() - DAY_MS);
      const account = (await tx.query("select * from house_accounts where email = $1", [key])).rows[0];
      if (account?.status === "approved") return { status: 200 as const, result: { status: "approved", send: true, tenant: account.to_tenant as string, member: account.to_member as string } };
      if (account?.status === "revoked") return { status: 200 as const, result: { status: "revoked", send: false } };
      const asked = (await tx.query("select count(*) filter (where email_hash = $1 and link_allowed)::int as mine, count(*) filter (where created_account)::int as made from house_signups where created_at > $2", [hash, since])).rows[0];
      const create = !account && asked.made < MAX_NEW_ACCOUNTS_PER_DAY;
      const send = (account !== undefined || create) && asked.mine < MAX_LINKS_PER_ADDRESS_PER_DAY;
      if (create) {
        await tx.query("insert into house_accounts (tenant_id, email, typed_name, created_at, updated_at) values ($1, $2, $3, $4, $4)", [tenantId, key, typed, now]);
        await note(tx, "signup", "Someone asked to sign in and is waiting for the owner");
      }
      await tx.query("insert into house_signups (tenant_id, email_hash, created_account, link_allowed, created_at) values ($1, $2, $3, $4, $5)", [tenantId, hash, create, send, now]);
      if (create) deps.changed();
      return { status: 200 as const, result: { status: "pending", send } };
    });
  }

  /** The emailed link was opened: the address is theirs. */
  async function verified(body: unknown): Promise<AccountAnswer<{ ok: true }>> {
    const key = keyOf((body as { email?: unknown } | null)?.email);
    if (!key) return { status: 422, reason: "email must be an email address" };
    return inHouse(async (tx) => {
      await tx.query("update house_accounts set verified_at = coalesce(verified_at, $2), updated_at = $2 where email = $1", [key, deps.clock()]);
      return { status: 200 as const, ok: true as const };
    });
  }

  /** What this address is, right now. The site's proxy asks on every request a client makes. */
  async function lookup(body: unknown): Promise<AccountAnswer<{ result: { status: string; tenant?: string; member?: string } }>> {
    const key = keyOf((body as { email?: unknown } | null)?.email);
    if (!key) return { status: 422, reason: "email must be an email address" };
    return inHouse(async (tx) => {
      const a = (await tx.query("select status, to_tenant, to_member from house_accounts where email = $1", [key])).rows[0];
      if (!a) return { status: 200 as const, result: { status: "unknown" } };
      return { status: 200 as const, result: a.status === "approved" ? { status: "approved", tenant: a.to_tenant as string, member: a.to_member as string } : { status: a.status as string } };
    });
  }

  /** Every account, those waiting first. Personal data on purpose: it is the owner's list of who has asked. */
  async function list(): Promise<AccountAnswer<{ accounts: AccountView[] }>> {
    return inHouse(async (tx) => ({
      status: 200 as const,
      accounts: (await tx.query("select * from house_accounts order by (status = 'pending') desc, created_at desc limit 500")).rows.map(view),
    }));
  }

  async function decide(id: string, change: { tenant: string; member: string } | null): Promise<AccountAnswer<{ account: AccountView }>> {
    if (!isUuid(id)) return { status: 404 };
    const owner = await deps.ownerId();
    if (!owner) return { status: 409, reason: "no_owner" };
    const now = deps.clock();
    const done = await inHouse(async (tx): Promise<AccountAnswer<{ account: AccountView }>> => {
      const a = (await tx.query("select * from house_accounts where account_id = $1 for update", [id])).rows[0];
      if (!a) return { status: 404 };
      // Only an address that has opened its link is attached to anything: otherwise it is only what somebody typed.
      if (change && a.verified_at === null) return { status: 409, reason: "address_not_verified" };
      const row = (await tx.query(
        "update house_accounts set status = $2, to_tenant = $3, to_member = $4, decided_by = $5, decided_at = $6, updated_at = $6 where account_id = $1 returning *",
        [id, change ? "approved" : "revoked", change?.tenant ?? null, change?.member ?? null, owner, now])).rows[0];
      await note(tx, change ? "account_approved" : "account_revoked", change ? "The owner approved an account and attached it to a tenant" : "The owner revoked an account");
      return { status: 200, account: view(row) };
    });
    deps.changed();
    return done;
  }

  /** The owner attaches an account to one client's tenant, as one member there. Always a client: never an owner. */
  async function approve(id: string, body: unknown): Promise<AccountAnswer<{ account: AccountView }>> {
    const { tenant, member } = (body ?? {}) as { tenant?: unknown; member?: unknown };
    if (typeof tenant !== "string" || !TENANT.test(tenant)) return { status: 422, reason: "tenant must be the client's tenant slug" };
    if (!isUuid(member)) return { status: 422, reason: "member must be the client's member id in that tenant's database" };
    return decide(id, { tenant, member: member.toLowerCase() });
  }

  return { signup, verified, lookup, list, approve, revoke: (id: string) => decide(id, null) };
}

export type Accounts = ReturnType<typeof createAccounts>;
