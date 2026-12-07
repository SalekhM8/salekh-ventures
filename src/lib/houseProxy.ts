/* Passing the house UI's requests to a White House runner. The token and the member are added here, on the server,
   so neither ever reaches the browser, and neither is ever taken from it.

   There is one runner per tenant (the owner's, and one for each client). WHICH runner a request goes to is decided
   by the tenant inside the signed session and by nothing else: not a header, not a cookie, not the path, not a
   query. A tenant with no runner set is answered 503. It is never given another tenant's runner.

   What may be asked is a closed list per role. Anything not on the list for that role is answered 404 here and is
   not passed on to any runner:

     the owner, on the owner's own tenant   the house's routes, as before
     the owner, on a client's tenant        read everything there; import the list; the letter wording; prepare
                                            drafts; the kill switch. Not the client's own decisions or approvals
     the owner, on their own desk           everything a client and an owner may do in a Property room (there is no
                                            client there: the owner decides), the desk's own list, a grade of works and quick checks
     a client                               their Property room and its leads, answers to their own approvals, their summaries
                                            and outputs, their own settings, and stopping everything. Nothing else

   Nothing of Next is used here, so it can be tested alone, with a faked fetch. */

import type { Identity } from "./houseAuth";
import type { HouseAccounts } from "./houseAccounts";
import { deskTenant, identitiesFor, ownerTenant, runnerFor, type Env } from "./houseMembers";

type Method = "GET" | "POST";
type Rule = [Method | "ANY", RegExp];

const ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const KIND = "(enquire|viewing|offer|letter|contact)";
const ROOM = "[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*";
const rule = (method: Rule[0], pattern: string): Rule => [method, new RegExp(`^${pattern}$`)];

/** The owner's own house. Unchanged from before there were clients. */
const OWNER_HOUSE: Rule[] = [
  rule("ANY", "v1/house"),
  rule("ANY", "v1/outputs/[\\w-]+"),
  rule("ANY", "v1/outputs/[\\w-]+/score"),
  rule("ANY", "v1/approvals/[\\w-]+"),
  rule("ANY", "v1/kill-switch"),
  rule("ANY", "v1/rooms/[\\w-]+:[\\w-]+/(run|acknowledge|approvals|calls|followups|followup-rung|plans)"),
  rule("ANY", "v1/prospects/[\\w-]+/(outcome|followup|put-back|plan)"),
  rule("ANY", "v1/followups/[\\w-]+"),
  rule("ANY", "v1/followups/[\\w-]+/decision"),
  rule("ANY", "v1/ask"),
  rule("ANY", "v1/instructions"),
  rule("ANY", "v1/instructions/[\\w-]+"),
  // Who has asked to sign in, and the owner's yes or no to each. (Signing up and looking up are the site's own calls, not the browser's.)
  rule("GET", "v1/accounts"),
  rule("POST", `v1/accounts/${ID}/(approve|revoke)`),
];

/** What both the client and the owner may do in a client's Property room. */
const PROPERTY_SHARED: Rule[] = [
  rule("GET", "v1/property/houses"),
  // The leads: a page at a time, and the counts for the board. Read by both.
  rule("GET", "v1/property/leads"),
  rule("GET", "v1/property/leads/counts"),
  // Where each house the client has done something about now stands. A read, by both.
  rule("GET", "v1/property/pipeline"),
  // The Inbox: every conversation; a reply written down, corrected, taken away, or dealt with; the client's note on a house.
  // The runner holds each to who may: the client, or the owner for them.
  rule("GET", "v1/property/inbox"),
  rule("POST", `v1/property/houses/${ID}/(replies|dealt-with|note)`),
  rule("POST", `v1/property/replies/${ID}`),
  rule("POST", `v1/property/replies/${ID}/remove`),
  // Letters prepared together: either may prepare a batch and read it. The one yes is the client's alone (below).
  rule("GET", "v1/property/letter-batches"),
  rule("POST", "v1/property/letter-batches"),
  rule("GET", `v1/property/letter-batches/${ID}`),
  rule("GET", `v1/property/houses/${ID}`),
  rule("POST", `v1/property/houses/${ID}/(agent|messages|letters|viewings)`),
  // A viewing is a record, not a yes: written down, and marked done or cancelled, by either.
  rule("POST", `v1/property/viewings/${ID}`),
  rule("POST", `v1/property/messages/${ID}`),
  rule("POST", `v1/property/letters/${ID}`),
  rule("GET", `v1/property/letters/${ID}/pdf`),
  rule("GET", "v1/property/suppressions"),
  rule("POST", "v1/property/suppressions"),
  rule("GET", "v1/property/summaries"),
  // The client's settings: read by both, changed by the client alone (below).
  rule("GET", "v1/property/settings"),
  rule("GET", `v1/outputs/${ID}`),
  rule("GET", "v1/property/templates"),
  rule("GET", `v1/property/templates/${KIND}`),
  rule("POST", `v1/property/templates/${KIND}/preview`),
];

/** The client's alone: Interested or Pass, and the yes. */
const CLIENT_ONLY: Rule[] = [
  rule("POST", `v1/property/houses/${ID}/decision`),
  rule("POST", `v1/property/messages/${ID}/decision`),
  rule("POST", `v1/property/letters/${ID}/decision`),
  rule("POST", `v1/property/letter-batches/${ID}/decision`),
  rule("POST", `v1/approvals/${ID}`),
  // The words that go out in the client's name are the client's to change.
  rule("POST", `v1/property/templates/${KIND}`),
  rule("POST", `v1/property/templates/${KIND}/reset`),
  // What may go without asking is the client's to say, and so is confirming the wording it would go with.
  rule("POST", "v1/property/settings"),
  rule("POST", "v1/property/templates/(enquire|viewing|letter)/confirm"),
  // The client may stop everything. Starting again is the owner's: the runner refuses a client who asks for that.
  rule("POST", "v1/kill-switch"),
];

/** The owner's alone, on a client's tenant. */
const OWNER_ON_CLIENT: Rule[] = [
  rule("GET", "v1/house"),
  rule("POST", "v1/property/import"),
  rule("GET", "v1/property/decisions"),
  rule("POST", "v1/property/letter-wording"),
  // The client's area, shown beside the wordmark.
  rule("POST", "v1/property/area"),
  rule("POST", "v1/kill-switch"),
  rule("GET", `v1/rooms/${ROOM}/approvals`),
  rule("POST", `v1/rooms/${ROOM}/run`),
];

/** The owner's own desk: its list, the works the owner says a house needs, and the quick checks on it. */
const DESK: Rule[] = [
  rule("GET", "v1/property/desk"),
  rule("POST", `v1/property/houses/${ID}/grade`),
  rule("POST", `v1/property/houses/${ID}/checks`),
];

const IMPORT = "v1/property/import";
const MAX_BODY = 64 * 1024;
const MAX_IMPORT_BODY = 1024 * 1024;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;
const LEADS = "v1/property/leads";
/** Preparing a batch of letters, or giving its one yes, is many letters' worth of work: it is given longer. */
const BATCH = /^v1\/property\/letter-batches(\/[0-9a-f-]{36}\/decision)?$/;
/** The filters and the page of the leads list: the only query passed on besides the import's version, each held to its own shape. */
const LEADS_QUERY: Record<string, RegExp> = {
  market: /^(on|off)$/, sell: /^[1-5]$/, profit: /^[1-5]$/, sell_is: /^[1-5]$/, profit_is: /^[1-5]$/, decided: /^(interested|pass|undecided)$/, list: /^(on|off)$/, ready: /^letter$/, sort: /^(rank|room|value)$/,
  page: /^\d{1,6}$/, per: /^\d{1,3}$/, council: /^[\p{L}\p{N} .,'&()-]{1,80}$/u, next: /^[A-Za-z ]{1,60}$/, q: /^[\p{L}\p{N} .,'&()/-]{1,80}$/u,
};

function rulesFor(identity: Identity, env: Env): Rule[] {
  // Signed up and not approved: nothing at all. No path is theirs, so no runner is ever asked anything for them.
  if (identity.role === "pending") return [];
  if (identity.role === "client") return identity.tenant === ownerTenant(env) ? [] : [...PROPERTY_SHARED, ...CLIENT_ONLY];
  if (identity.tenant === ownerTenant(env)) return OWNER_HOUSE;
  // The owner's own desk has no client: the owner is the one who decides there, so the client's own routes are theirs too.
  if (identity.tenant === deskTenant(env)) return [...PROPERTY_SHARED, ...OWNER_ON_CLIENT, ...CLIENT_ONLY, ...DESK];
  return [...PROPERTY_SHARED, ...OWNER_ON_CLIENT];
}

/** May this person ask this of their tenant's runner? `path` is the joined path, already decoded. */
export function allowedFor(identity: Identity, env: Env, method: string, path: string): boolean {
  return rulesFor(identity, env).some(([m, re]) => (m === "ANY" || m === method) && re.test(path));
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const NOT_FOUND = () => json(404, { reason: "not_found" });

export interface ProxyInput {
  request: Request;
  /** The path after /api/house/, as segments. */
  path: string[];
  /** Who the signed session says this is. null: nobody. */
  identity: Identity | null;
  env: Env;
  fetch: typeof fetch;
  /** The owner's house's record of who was approved. Needed for any client who is not on the server's own list. */
  accounts?: HouseAccounts | null;
}

export async function proxyHouse(input: ProxyInput): Promise<Response> {
  const { request, identity, env } = input;
  if (!identity) return json(401, { reason: "not_signed_in" });
  const method = request.method;
  if (method !== "GET" && method !== "POST") return NOT_FOUND();
  // A change must come from this site's own pages, never from another site's form or script.
  if (method === "POST") {
    const origin = request.headers.get("origin");
    if (origin) {
      let host: string | null = null;
      try { host = new URL(origin).host; } catch { host = null; }
      const here = [request.headers.get("host"), (() => { try { return new URL(request.url).host; } catch { return null; } })()];
      if (!host || !here.includes(host)) return json(403, { reason: "bad_origin" });
    }
  }
  let joined: string;
  try {
    joined = input.path.map(decodeURIComponent).join("/");
  } catch {
    return NOT_FOUND();
  }
  // Checked against the closed list for this person's role. The patterns admit no "..", no "%", no "?" and no stray slash.
  if (!allowedFor(identity, env, method, joined)) return NOT_FOUND();

  // A client who signed up (and is not on the server's own list) is checked against their account as it stands NOW:
  // approved, for this very tenant, as this very member. Revoked or re-attached elsewhere, the session is worth nothing.
  if (identity.role === "client" && !identitiesFor(identity.email, env).some((i) => i.tenant === identity.tenant && i.member === identity.member && i.role === "client")) {
    const state = input.accounts ? await input.accounts.lookup(identity.email) : { status: "unavailable" as const };
    if (state.status === "unavailable") return json(503, { reason: "accounts_unavailable" });
    if (state.status !== "approved" || state.tenant !== identity.tenant || state.member !== identity.member) return json(401, { reason: "not_signed_in" });
  }

  // The runner: this session's tenant's own, or none.
  const runner = runnerFor(identity.tenant, env);
  if (!runner) return json(503, { reason: "runner_not_connected" });

  // The one query that is passed on: the version of a list being imported.
  let query = "";
  if (joined === IMPORT) {
    const version = new URL(request.url).searchParams.get("version");
    if (version !== null) {
      if (!VERSION.test(version)) return NOT_FOUND();
      query = `?version=${encodeURIComponent(version)}`;
    }
  }
  if (joined === LEADS) {
    const asked = new URL(request.url).searchParams;
    const kept = new URLSearchParams();
    for (const [name, value] of asked) {
      // A name that is not a filter, a value that is not its shape, or the same name twice: not passed on at all.
      if (!LEADS_QUERY[name]?.test(value) || kept.has(name)) return NOT_FOUND();
      kept.set(name, value);
    }
    if ([...kept].length > 0) query = `?${kept.toString()}`;
  }

  let body: ArrayBuffer | undefined;
  if (method === "POST") {
    const limit = joined === IMPORT ? MAX_IMPORT_BODY : MAX_BODY;
    const declared = Number(request.headers.get("content-length") ?? 0);
    if (declared > limit) return json(413, { reason: "body_too_large" });
    body = await request.arrayBuffer();
    if (body.byteLength > limit) return json(413, { reason: "body_too_large" });
  }

  // Approving an account attaches a person to a tenant. It must be a client's tenant that has a runner of its own.
  if (/^v1\/accounts\/[0-9a-f-]{36}\/approve$/.test(joined)) {
    let tenant: unknown;
    try { tenant = (JSON.parse(new TextDecoder().decode(body)) as { tenant?: unknown }).tenant; } catch { tenant = null; }
    if (typeof tenant !== "string" || tenant === ownerTenant(env) || !runnerFor(tenant, env)) return json(422, { reason: "no_runner_for_that_tenant" });
  }

  try {
    const res = await input.fetch(`${runner.url}/${joined}${query}`, {
      method,
      // Exactly these and no others. The member is the one in the signed session: the browser cannot name one.
      headers: { authorization: `Bearer ${runner.token}`, "content-type": "application/json", ...(identity.member ? { "x-wh-member": identity.member } : {}) },
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(joined === IMPORT || (method === "POST" && BATCH.test(joined)) ? 30_000 : 8000),
    });
    // A letter's PDF is passed through byte for byte. Everything else from a runner is JSON.
    const pdf = (res.headers.get("content-type") ?? "").startsWith("application/pdf");
    return new Response(await res.arrayBuffer(), { status: res.status, headers: { "content-type": pdf ? "application/pdf" : "application/json", "cache-control": "no-store" } });
  } catch {
    return json(503, { reason: "runner_unreachable" });
  }
}
