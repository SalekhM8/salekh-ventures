// Self-serve sign-up, the site's side: pending reaches nothing, approval is for one tenant only, a revoke is at once.
// The owner's house and the runners are a faked fetch. Every address, id, token and name here is a TEST FIXTURE.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLinkToken, checkSession, makeSession, type Identity } from "../houseAuth";
import { createHouseAccounts, identityOf } from "../houseAccounts";
import { proxyHouse } from "../houseProxy";
import { createLinkLimiter, planSignIn } from "../houseSignIn";

const OWNER_RUNNER = "https://owner-runner.example.test";
const RUNNER_A = "https://client-a-runner.example.test";
const RUNNER_B = "https://client-b-runner.example.test";
const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_A = "33333333-3333-4333-8333-333333333333";
const MEMBER_B = "55555555-5555-4555-8555-555555555555";
const ACCOUNT = "66666666-6666-4666-8666-666666666666";
const OWNER: Identity = { email: "operator@fixture-operator.example.test", member: OWNER_ID, tenant: "fixture-owner", role: "owner" };
const NEW = "newcomer@fixture-client.example.test";
const ENV = {
  HOUSE_SESSION_SECRET: "fixture-session-secret-0123456789abcdef", HOUSE_OWNER_TENANT: "fixture-owner", HOUSE_MEMBERS: JSON.stringify([OWNER]),
  WH_RUNNER_URL: OWNER_RUNNER, WH_API_TOKEN: "fixture-owner-token-aaaaaaaaaaaaaaaaaaaaaaaa",
  WH_RUNNER_URL_FIXTURE_A: RUNNER_A, WH_API_TOKEN_FIXTURE_A: "fixture-a-token-bbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  WH_RUNNER_URL_FIXTURE_B: RUNNER_B, WH_API_TOKEN_FIXTURE_B: "fixture-b-token-cccccccccccccccccccccccccccc",
};
const NOW = Date.UTC(2026, 11, 2, 10, 0, 0);
const SITE = "https://house.example.test";

/** The owner's house (its accounts, in memory, as the runner keeps them) and two clients' runners. */
function world() {
  const accounts = new Map<string, { status: string; tenant?: string; member?: string; name?: string; verified?: boolean; links: number }>();
  const calls: { url: string; member: string | null }[] = [];
  let down = false;
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, member: new Headers(init?.headers).get("x-wh-member") });
    if (!url.startsWith(OWNER_RUNNER)) return Response.json({ from: url.startsWith(RUNNER_A) ? "a" : "b" });
    if (down) throw new Error("fixture: the owner's runner is down");
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${ENV.WH_API_TOKEN}`) return Response.json({ error: "unauthorised" }, { status: 401 });
    const body = init?.body ? JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as ArrayBuffer)) : {};
    const path = new URL(url).pathname;
    const a = accounts.get(body.email);
    const state = (x: typeof a) => (!x ? { status: "unknown" } : x.status === "approved" ? { status: "approved", tenant: x.tenant, member: x.member } : { status: x.status });
    if (path === "/v1/accounts/lookup") return Response.json(state(a));
    if (path === "/v1/accounts/verified") { if (a) a.verified = true; return Response.json({ ok: true }); }
    if (path === "/v1/accounts/signup") {
      if (!a) { accounts.set(body.email, { status: "pending", name: body.name, links: 1 }); return Response.json({ status: "pending", send: true }); }
      a.links += 1;
      return Response.json({ ...state(a), send: a.status === "approved" || (a.status === "pending" && a.links <= 3) });
    }
    if (path === `/v1/accounts/${ACCOUNT}/approve`) { const x = accounts.get(NEW); if (x) Object.assign(x, { status: "approved", tenant: body.tenant, member: body.member }); return Response.json({ account: { status: "approved" } }); }
    if (path === `/v1/accounts/${ACCOUNT}/revoke`) { const x = accounts.get(NEW); if (x) x.status = "revoked"; return Response.json({ account: { status: "revoked" } }); }
    return Response.json({ ok: true });
  }) as typeof fetch;
  const house = createHouseAccounts(ENV, fetcher);
  const ask = async (who: Identity | null, method: "GET" | "POST", path: string, body?: unknown) => {
    const request = new Request(`${SITE}/api/house/${path}`, { method, headers: method === "POST" ? { origin: SITE, "content-type": "application/json" } : {}, body: method === "POST" ? JSON.stringify(body ?? {}) : undefined });
    const cookie = who ? makeSession(who, { env: ENV, now: NOW }) : null;
    const res = await proxyHouse({ request, path: path.split("/"), identity: checkSession(cookie, { env: ENV, now: NOW }), env: ENV, fetch: fetcher, accounts: house });
    return { status: res.status, text: await res.text() };
  };
  const signIn = (email: string, name?: string, now = NOW, limiter = createLinkLimiter()) => planSignIn({ email, name }, { env: ENV, now, limiter, site: SITE, accounts: house });
  const who = async (plan: Awaited<ReturnType<typeof signIn>>) => checkLinkToken(new URL((plan as { link: string }).link).searchParams.get("t"), { env: ENV, now: NOW });
  return { accounts, calls, fetcher, house, ask, signIn, who, toClients: () => calls.filter((c) => !c.url.startsWith(OWNER_RUNNER)), setDown: (v: boolean) => { down = v; } };
}

test("a new person signs up: they get a link that opens a pending account, which reaches no runner by any path", async () => {
  const w = world();
  const plan = await w.signIn(` ${NEW.toUpperCase()} `, "Fixture Newcomer");
  assert.deepEqual([plan?.to, plan?.role], [NEW, "pending"]);
  const pending = (await w.who(plan)) as Identity;
  assert.deepEqual(pending, { email: NEW, member: null, tenant: "pending", role: "pending" });
  assert.equal(w.accounts.get(NEW)?.name, "Fixture Newcomer", "the typed name went to the owner as a label");
  // Signed in as pending: every path is not found, and nothing is asked of any runner. Not even the owner's.
  const before = w.calls.length;
  for (const [method, path] of [["GET", "v1/house"], ["GET", "v1/property/houses"], ["POST", "v1/property/import"], ["GET", "v1/accounts"], ["POST", `v1/accounts/${ACCOUNT}/approve`], ["GET", "v1/property/summaries"], ["POST", "v1/kill-switch"], ["GET", "v1/instructions"]] as const) {
    assert.deepEqual([(await w.ask(pending, method, path)).status, w.calls.length], [404, before], path);
  }
  // A pending identity cannot be dressed up as anything else: who it is was signed.
  const session = makeSession(pending, { env: ENV, now: NOW }) as string;
  const [v, body, sig] = session.split(".");
  const payload = JSON.parse(Buffer.from(body as string, "base64url").toString("utf8"));
  for (const change of [{ r: "client", t: "fixture-a", m: MEMBER_A }, { r: "owner", t: "fixture-owner" }, { t: "fixture-a" }, { m: MEMBER_A }]) {
    assert.equal(checkSession(`${v}.${Buffer.from(JSON.stringify({ ...payload, ...change })).toString("base64url")}.${sig}`, { env: ENV, now: NOW }), null, JSON.stringify(change));
  }
  // And a pending identity is only ever "pending, of no tenant": the half-shapes are never signed at all.
  for (const half of [{ ...pending, role: "client" }, { ...pending, tenant: "fixture-a" }, { ...pending, member: MEMBER_A }]) assert.equal(makeSession(half as Identity, { env: ENV, now: NOW }), null, JSON.stringify(half));
  // The typed name is never who someone is: typing the owner's name, or anything else, changes nothing.
  const named = await w.signIn("another@fixture-client.example.test", "Fixture Operator (owner)");
  assert.equal((await w.who(named))?.role, "pending");
});

test("the owner approves the account onto tenant A: it then reaches A's runner as that member, and never B's or the owner's", async () => {
  const w = world();
  await w.signIn(NEW, "Fixture Newcomer");
  await w.house.verified(NEW);
  // The owner, in their own house, approves. A tenant with no runner of its own, or the owner's own tenant, is refused before the house is asked.
  assert.equal((await w.ask(OWNER, "POST", `v1/accounts/${ACCOUNT}/approve`, { tenant: "fixture-nowhere", member: MEMBER_A })).status, 422);
  assert.equal((await w.ask(OWNER, "POST", `v1/accounts/${ACCOUNT}/approve`, { tenant: "fixture-owner", member: MEMBER_A })).status, 422);
  assert.equal(w.accounts.get(NEW)?.status, "pending");
  assert.equal((await w.ask(OWNER, "POST", `v1/accounts/${ACCOUNT}/approve`, { tenant: "fixture-a", member: MEMBER_A })).status, 200);
  assert.equal((await w.ask(OWNER, "GET", "v1/accounts")).status, 200);

  const client = (await w.who(await w.signIn(NEW, undefined, NOW + 120_000))) as Identity;
  assert.deepEqual(client, { email: NEW, member: MEMBER_A, tenant: "fixture-a", role: "client" });
  assert.equal((await w.ask(client, "GET", "v1/property/houses")).status, 200);
  assert.deepEqual(w.toClients().map((c) => [c.url, c.member]), [[`${RUNNER_A}/v1/property/houses`, MEMBER_A]]);
  // A session that says tenant B for the same address (as if left over from another approval) is worth nothing: the account says A.
  const onB: Identity = { ...client, tenant: "fixture-b", member: MEMBER_B };
  assert.deepEqual([(await w.ask(onB, "GET", "v1/property/houses")).status, w.toClients().length], [401, 1]);
  assert.equal((await w.ask({ ...client, member: MEMBER_B }, "GET", "v1/property/houses")).status, 401, "nor as another member of A");
  // The owner's own paths are not the client's, approved or not.
  for (const path of ["v1/house", "v1/accounts", "v1/instructions"]) assert.equal((await w.ask(client, "GET", path)).status, 404);
  assert.equal(w.calls.filter((c) => c.url.startsWith(`${OWNER_RUNNER}/v1/house`)).length, 0);
  // The owner's house can never make someone an owner, or put them on the owner's own tenant: such an answer is not believed.
  assert.equal(identityOf(NEW, { status: "approved", tenant: "fixture-a", member: MEMBER_A })?.role, "client");
  w.accounts.set(NEW, { status: "approved", tenant: "fixture-owner", member: OWNER_ID, links: 0 });
  assert.deepEqual(await w.house.lookup(NEW), { status: "unavailable" });
  assert.equal(await w.signIn(NEW, undefined, NOW + 300_000), null);
});

test("revoking works at once: the very next request is refused, with the session still unexpired, and no new link is sent", async () => {
  const w = world();
  await w.signIn(NEW);
  await w.ask(OWNER, "POST", `v1/accounts/${ACCOUNT}/approve`, { tenant: "fixture-a", member: MEMBER_A });
  const client: Identity = { email: NEW, member: MEMBER_A, tenant: "fixture-a", role: "client" };
  assert.equal((await w.ask(client, "GET", "v1/property/houses")).status, 200);
  assert.equal((await w.ask(OWNER, "POST", `v1/accounts/${ACCOUNT}/revoke`)).status, 200);
  const after = w.toClients().length;
  for (const [method, path] of [["GET", "v1/property/houses"], ["POST", "v1/property/suppressions"], ["GET", "v1/property/summaries"]] as const) {
    assert.deepEqual([(await w.ask(client, method, path)).status, w.toClients().length], [401, after], path);
  }
  assert.equal(await w.signIn(NEW, "Fixture Newcomer", NOW + 120_000), null);
  // If the owner's house cannot be asked, nobody is let in on a guess.
  await w.ask(OWNER, "POST", `v1/accounts/${ACCOUNT}/approve`, { tenant: "fixture-a", member: MEMBER_A });
  w.setDown(true);
  assert.deepEqual([(await w.ask(client, "GET", "v1/property/houses")).status, w.toClients().length], [503, after]);
  assert.equal(await w.signIn("someone-new@fixture-client.example.test", "Fixture", NOW + 240_000), null);
});

test("the same answer for any address, and limits: one link a minute per address here, and the house's own caps on top", async () => {
  const w = world();
  const limiter = createLinkLimiter();
  assert.ok(await w.signIn(NEW, "Fixture Newcomer", NOW, limiter));
  assert.equal(await w.signIn(NEW, "Fixture Newcomer", NOW + 30_000, limiter), null, "within the minute");
  assert.equal(w.accounts.get(NEW)?.links, 1, "and the house was not even asked");
  // Past the house's cap for one address, nothing more goes, minute or no minute.
  const sent = [];
  for (let i = 1; i <= 5; i += 1) sent.push((await w.signIn(NEW, "Fixture Newcomer", NOW + i * 61_000, limiter)) !== null);
  assert.deepEqual(sent, [true, true, false, false, false]);
  for (const junk of ["", "not an address", null, 5, "x".repeat(400)]) assert.equal(await planSignIn({ email: junk }, { env: ENV, now: NOW, limiter: createLinkLimiter(), site: SITE, accounts: w.house }), null);
  // The owner is on the server's own list: their link never depends on the accounts, and is never pending.
  const owner = await w.signIn(OWNER.email);
  assert.deepEqual([(await w.who(owner))?.role, w.accounts.has(OWNER.email)], ["owner", false]);
});
