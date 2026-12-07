// The site's proxy to the runners, and the site's part of the isolation test (CLIENT_TENANT_PLAN.md, items 1 and 2).
// The runners are a faked fetch. Every address, id, token and name here is a TEST FIXTURE. Nobody here is real.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLinkToken, checkSession, makeLinkToken, makeSession, type Identity } from "../houseAuth";
import { proxyHouse } from "../houseProxy";
import { createLinkLimiter, planSignInLink } from "../houseSignIn";

const OWNER_RUNNER = "https://owner-runner.example.test";
const CLIENT_RUNNER = "https://client-runner.example.test";
const MARKER = "MARKER-OWNER-7f3a91c2"; // stands for anything of the owner's
const OWNER_WORDS = /roots|mastore|twilight|salekh-ventures|MARKER-OWNER/i;
const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const OWNER_ON_CLIENT_ID = "22222222-2222-4222-8222-222222222222";
const CLIENT_ID = "33333333-3333-4333-8333-333333333333";
const ID = "44444444-4444-4444-8444-444444444444";
const OWNER: Identity = { email: "operator@fixture-operator.example.test", member: OWNER_ID, tenant: "fixture-owner", role: "owner" };
const OWNER_ON_CLIENT: Identity = { ...OWNER, member: OWNER_ON_CLIENT_ID, tenant: "fixture-client" };
const CLIENT: Identity = { email: "client@fixture-client.example.test", member: CLIENT_ID, tenant: "fixture-client", role: "client" };
const ENV = {
  HOUSE_SESSION_SECRET: "fixture-session-secret-0123456789abcdef", HOUSE_OWNER_TENANT: "fixture-owner",
  HOUSE_MEMBERS: JSON.stringify([OWNER, OWNER_ON_CLIENT, CLIENT]),
  WH_RUNNER_URL: OWNER_RUNNER, WH_API_TOKEN: "fixture-owner-token-aaaaaaaaaaaaaaaaaaaaaaaa",
  WH_RUNNER_URL_FIXTURE_CLIENT: CLIENT_RUNNER, WH_API_TOKEN_FIXTURE_CLIENT: "fixture-client-token-bbbbbbbbbbbbbbbbbbbbbbbb",
};
const NOW = Date.UTC(2026, 11, 2, 10, 0, 0);

interface Call { url: string; method: string; headers: Record<string, string>; body: Buffer | null }

/** Two runners. The owner's answers with the owner's own words, so that anything reaching it would show. */
function runners() {
  const calls: Call[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    calls.push({ url, method: init?.method ?? "GET", headers, body: init?.body ? Buffer.from(init.body as ArrayBuffer) : null });
    if (url.startsWith(OWNER_RUNNER)) return Response.json({ rooms: [{ id: "roots:data" }, { id: "salekh-ventures:outreach" }], marker: MARKER });
    if (url.endsWith("/pdf")) return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x80, 0x0a]), { headers: { "content-type": "application/pdf" } });
    return Response.json({ ok: true, from: "the client's runner" });
  }) as typeof fetch;
  return { calls, fetcher, toOwner: () => calls.filter((c) => c.url.startsWith(OWNER_RUNNER)) };
}

/** A request as the browser would send it to /api/house/<path>, with a session cookie for `who` (or the cookie given). */
async function ask(r: ReturnType<typeof runners>, who: Identity | null | { cookie: string }, method: "GET" | "POST", path: string, opts: { body?: unknown; headers?: Record<string, string>; env?: Record<string, string | undefined> } = {}) {
  const env = opts.env ?? ENV;
  const cookie = who === null ? undefined : "cookie" in who ? who.cookie : (makeSession(who, { env: ENV, now: NOW }) as string);
  const [pathname, query] = path.split("?");
  const request = new Request(`https://house.example.test/api/house/${pathname}${query ? `?${query}` : ""}`, {
    method, headers: { host: "house.example.test", ...(method === "POST" ? { origin: "https://house.example.test", "content-type": "application/json" } : {}), ...opts.headers },
    body: method === "POST" ? (typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body ?? {})) : undefined,
  });
  const res = await proxyHouse({ request, path: (pathname as string).split("/"), identity: checkSession(cookie, { env, now: NOW }), env, fetch: r.fetcher });
  const bytes = Buffer.from(await res.arrayBuffer());
  return { status: res.status, type: res.headers.get("content-type"), bytes, text: bytes.toString("utf8") };
}

const room = "fixture-client-property:property";
/** Everything the client's screens need. */
const CLIENT_PATHS: ["GET" | "POST", string][] = [
  ["GET", "v1/property/houses"], ["GET", `v1/property/houses/${ID}`], ["POST", `v1/property/houses/${ID}/decision`], ["POST", `v1/property/houses/${ID}/agent`],
  ["POST", `v1/property/houses/${ID}/messages`], ["POST", `v1/property/houses/${ID}/letters`], ["POST", `v1/property/messages/${ID}`], ["POST", `v1/property/messages/${ID}/decision`],
  ["POST", `v1/property/letters/${ID}`], ["POST", `v1/property/letters/${ID}/decision`], ["GET", `v1/property/letters/${ID}/pdf`], ["POST", "v1/property/suppressions"],
  ["GET", "v1/property/summaries"], ["GET", `v1/outputs/${ID}`], ["POST", `v1/approvals/${ID}`],
  ["GET", "v1/property/templates"], ["GET", "v1/property/templates/offer"], ["POST", "v1/property/templates/letter"], ["POST", "v1/property/templates/enquire/reset"], ["POST", "v1/property/templates/viewing/preview"],
  ["GET", "v1/property/settings"], ["POST", "v1/property/settings"], ["POST", "v1/property/templates/letter/confirm"], ["GET", "v1/property/suppressions"], ["POST", "v1/kill-switch"],
  ["POST", `v1/property/houses/${ID}/viewings`], ["POST", `v1/property/viewings/${ID}`],
  ["GET", "v1/property/leads"], ["GET", "v1/property/leads?market=off&sell=3&profit_is=4&q=12%20Fixture%20Row&page=2&per=50"], ["GET", "v1/property/leads/counts"], ["GET", "v1/property/pipeline"], ["GET", "v1/property/leads?sort=room&ready=letter"],
  ["GET", "v1/property/inbox"], ["POST", `v1/property/houses/${ID}/replies`], ["POST", `v1/property/houses/${ID}/dealt-with`], ["POST", `v1/property/houses/${ID}/note`], ["POST", `v1/property/replies/${ID}`], ["POST", `v1/property/replies/${ID}/remove`],
  ["GET", "v1/property/letter-batches"], ["POST", "v1/property/letter-batches"], ["GET", `v1/property/letter-batches/${ID}`], ["POST", `v1/property/letter-batches/${ID}/decision`],
];
/** The owner's own, and what only an owner may do on a client's tenant. None of it is the client's. */
const NOT_THE_CLIENTS: ["GET" | "POST", string][] = [
  ["GET", "v1/house"], ["GET", "v1/kill-switch"], ["POST", "v1/property/templates/offer/confirm"], ["POST", "v1/property/settings/reset"], ["POST", "v1/ask"], ["GET", "v1/instructions"], ["POST", `v1/instructions/${ID}`],
  ["GET", "v1/rooms/salekh-ventures:outreach/approvals"], ["GET", "v1/rooms/salekh-ventures:outreach/calls"], ["GET", "v1/rooms/salekh-ventures:outreach/followups"],
  ["GET", "v1/rooms/salekh-ventures:outreach/plans"], ["POST", "v1/rooms/roots:data/run"], ["POST", "v1/rooms/salekh-ventures:outreach/followup-rung"], ["POST", "v1/rooms/roots:data/acknowledge"],
  ["POST", `v1/followups/${ID}`], ["POST", `v1/followups/${ID}/decision`], ["POST", `v1/prospects/${ID}/outcome`], ["POST", `v1/prospects/${ID}/plan`], ["POST", `v1/outputs/${ID}/score`],
  ["POST", "v1/property/import?version=fixture-v1"], ["GET", "v1/property/decisions"], ["POST", "v1/property/letter-wording"], ["POST", "v1/approvals/batch"],
  ["GET", `v1/rooms/${room}/approvals`], ["POST", `v1/rooms/${room}/run`],
  // And things that are not routes at all, or try to climb out of one.
  ["GET", "v1"], ["GET", "health"], ["GET", "v1/property"], ["GET", "v1/property/houses/../../house"], ["GET", "v1/property/houses/%2e%2e/%2e%2e/house"], ["GET", `v1/outputs/${ID}/../../house`],
  ["GET", "v1/property/houses/not-an-id"], ["GET", "v1/property/templates/sms"], ["POST", "v1/property/templates/offer/delete"], ["POST", `v1/property/houses/${ID}/title`], ["GET", `v1/property/letters/${ID}/pdf/extra`], ["GET", "v2/property/houses"],
  ["GET", `v1/property/houses/${ID}/viewings`], ["GET", `v1/property/viewings/${ID}`], ["GET", "v1/property/viewings"], ["POST", "v1/property/viewings"], ["POST", "v1/property/viewings/not-an-id"], ["POST", `v1/property/viewings/${ID}/delete`],
  // The leads are loaded by the owner, straight to the runner. A filter is one of a fixed list, each of its own shape, once.
  ["POST", "v1/property/leads/import"], ["POST", "v1/property/leads"], ["GET", `v1/property/leads/${ID}`], ["GET", "v1/property/leads?tenant=fixture-owner"], ["GET", "v1/property/leads?sell=9"],
  ["GET", "v1/property/leads?market=on&market=off"], ["GET", "v1/property/leads?q=%3Cscript%3E"], ["GET", "v1/property/leads/counts/extra"], ["POST", "v1/property/pipeline"], ["GET", "v1/property/pipeline/extra"], ["POST", "v1/property/area"], ["POST", "v1/property/inbox"], ["GET", `v1/property/inbox/${ID}`],
  ["GET", `v1/property/houses/${ID}/replies`], ["GET", `v1/property/replies/${ID}`], ["POST", `v1/property/replies/${ID}/delete`], ["POST", "v1/property/replies"], ["GET", `v1/property/houses/${ID}/note`],
  // The desk is the owner's own, on the owner's own desk only.
  ["GET", "v1/property/desk"], ["POST", `v1/property/houses/${ID}/grade`], ["POST", `v1/property/houses/${ID}/checks`],
  ["GET", "v1/property/leads?sort=price"], ["GET", "v1/property/leads?ready=email"], ["GET", "v1/property/leads?sort=rank&sort=room"], ["GET", `v1/property/letter-batches/${ID}/decision`], ["POST", `v1/property/letter-batches/${ID}`],
];

test("isolation item 1, the session: a link made for the client yields only the client's session; a changed tenant or member fails; an address not on the list gets no email", () => {
  const link = makeLinkToken(CLIENT, { env: ENV, now: NOW });
  const identity = checkLinkToken(link, { env: ENV, now: NOW }) as Identity;
  assert.deepEqual(identity, CLIENT);
  const session = makeSession(identity, { env: ENV, now: NOW }) as string;
  assert.deepEqual(checkSession(session, { env: ENV, now: NOW }), CLIENT);
  const [v, body, sig] = session.split(".");
  const payload = JSON.parse(Buffer.from(body as string, "base64url").toString("utf8"));
  for (const change of [{ t: "fixture-owner" }, { m: OWNER_ID }, { r: "owner" }, { t: "fixture-owner", m: OWNER_ID, r: "owner", a: OWNER.email }]) {
    const forged = `${v}.${Buffer.from(JSON.stringify({ ...payload, ...change })).toString("base64url")}.${sig}`;
    assert.equal(checkSession(forged, { env: ENV, now: NOW }), null, JSON.stringify(change));
  }
  const limiter = createLinkLimiter();
  const plan = (email: string) => planSignInLink(email, { env: ENV, now: NOW, limiter, site: "https://house.example.test" });
  assert.equal(plan("stranger@fixture-elsewhere.example.test"), null, "nothing is sent");
  const sent = plan(CLIENT.email);
  assert.equal(sent?.to, CLIENT.email);
  assert.deepEqual(checkLinkToken(new URL(sent?.link as string).searchParams.get("t"), { env: ENV, now: NOW }), CLIENT);
});

test("isolation item 2, the routing: with the client's session nothing ever reaches the owner's runner, by any path, and no answer names anything of the owner's", async () => {
  const r = runners();
  const answers: { path: string; status: number; text: string }[] = [];
  for (const [method, path] of CLIENT_PATHS) {
    const res = await ask(r, CLIENT, method, path);
    answers.push({ path, status: res.status, text: res.text });
    assert.equal(res.status, 200, `${method} ${path}`);
  }
  assert.equal(r.calls.length, CLIENT_PATHS.length);
  for (const call of r.calls) {
    assert.ok(call.url.startsWith(`${CLIENT_RUNNER}/v1/`), call.url);
    assert.equal(call.headers.authorization, `Bearer ${ENV.WH_API_TOKEN_FIXTURE_CLIENT}`);
    assert.equal(call.headers["x-wh-member"], CLIENT_ID);
  }
  const before = r.calls.length;
  for (const [method, path] of NOT_THE_CLIENTS) {
    const res = await ask(r, CLIENT, method, path);
    answers.push({ path, status: res.status, text: res.text });
    assert.deepEqual([res.status, res.text], [404, JSON.stringify({ reason: "not_found" })], `${method} ${path}`);
  }
  assert.equal(r.calls.length, before, "not one of those was passed on to any runner");
  assert.deepEqual(r.toOwner(), [], "the owner's runner was never called");
  for (const a of answers) assert.ok(!OWNER_WORDS.test(a.text), `${a.path}: ${a.text.slice(0, 80)}`);
  // The wrong method on a right path is not found either.
  assert.equal((await ask(r, CLIENT, "POST", "v1/property/houses")).status, 404);
  assert.equal((await ask(r, CLIENT, "GET", `v1/property/messages/${ID}/decision`)).status, 404);
});

test("the leads list: its filters and its page are passed on as they were asked, and nothing else in the address is", async () => {
  const r = runners();
  assert.equal((await ask(r, CLIENT, "GET", "v1/property/leads?market=off&sell=3&profit_is=4&council=Fixture%20Vale&next=Send%20a%20letter&q=ZZ1%201ZZ&decided=undecided&list=on&page=3&per=200")).status, 200);
  const sent = new URL(r.calls[0]?.url as string);
  assert.equal(`${sent.origin}${sent.pathname}`, `${CLIENT_RUNNER}/v1/property/leads`);
  assert.deepEqual(Object.fromEntries(sent.searchParams), { market: "off", sell: "3", profit_is: "4", council: "Fixture Vale", next: "Send a letter", q: "ZZ1 1ZZ", decided: "undecided", list: "on", page: "3", per: "200" });
  assert.equal((await ask(r, CLIENT, "GET", "v1/property/leads")).status, 200);
  assert.equal(r.calls[1]?.url, `${CLIENT_RUNNER}/v1/property/leads`);
  // A query on any other path is still dropped: only the leads list and the import's version carry one.
  assert.equal((await ask(r, CLIENT, "GET", "v1/property/leads/counts?market=off")).status, 200);
  assert.equal(r.calls[2]?.url, `${CLIENT_RUNNER}/v1/property/leads/counts`);
});

test("the runner is chosen by the tenant in the signed session and by nothing the browser sends", async () => {
  const r = runners();
  // The browser tries to name a member, a tenant, a token and a runner of its own. All of it is dropped.
  const res = await ask(r, CLIENT, "GET", "v1/property/houses?tenant=fixture-owner&runner=https://owner-runner.example.test", {
    headers: { "x-wh-member": OWNER_ID, "x-wh-tenant": "fixture-owner", authorization: "Bearer stolen", "x-forwarded-host": "owner-runner.example.test", cookie: "tenant=fixture-owner" },
  });
  assert.equal(res.status, 200);
  assert.deepEqual([r.calls[0]?.url, r.calls[0]?.headers["x-wh-member"], r.calls[0]?.headers.authorization], [`${CLIENT_RUNNER}/v1/property/houses`, CLIENT_ID, `Bearer ${ENV.WH_API_TOKEN_FIXTURE_CLIENT}`]);
  assert.deepEqual(Object.keys(r.calls[0]?.headers ?? {}).sort(), ["authorization", "content-type", "x-wh-member"], "nothing else of the browser's request is passed on");
  // No session, a forged one, one signed with another secret: nobody, and no runner is called.
  const forged = (makeSession(CLIENT, { env: ENV, now: NOW }) as string).replace(/\.[^.]+$/, ".AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  const other = makeSession(OWNER, { env: { ...ENV, HOUSE_SESSION_SECRET: "another-fixture-secret-0123456789abcdef" }, now: NOW }) as string;
  for (const who of [null, { cookie: forged }, { cookie: other }, { cookie: "" }]) {
    const refused = await ask(r, who, "GET", "v1/property/houses");
    assert.deepEqual([refused.status, refused.text], [401, JSON.stringify({ reason: "not_signed_in" })]);
  }
  assert.equal(r.calls.length, 1);
  // A tenant with no runner set is never given another's: 503, and nothing is called.
  const noRunner = await ask(r, CLIENT, "GET", "v1/property/houses", { env: { ...ENV, WH_RUNNER_URL_FIXTURE_CLIENT: undefined } });
  assert.deepEqual([noRunner.status, noRunner.text], [503, JSON.stringify({ reason: "runner_not_connected" })]);
  // Nor when a client's tenant has been pointed at the owner's runner by mistake.
  const crossed = await ask(r, CLIENT, "GET", "v1/property/houses", { env: { ...ENV, WH_RUNNER_URL_FIXTURE_CLIENT: OWNER_RUNNER } });
  assert.equal(crossed.status, 503);
  assert.equal(r.calls.length, 1);
  assert.deepEqual(r.toOwner(), []);
});

test("the owner: their own house on their own runner as before; a client's tenant through that client's runner, as the member they are there", async () => {
  const r = runners();
  for (const [method, path] of [["GET", "v1/house"], ["POST", "v1/kill-switch"], ["GET", "v1/rooms/salekh-ventures:outreach/followups"], ["POST", `v1/approvals/${ID}`], ["POST", "v1/approvals/batch"], ["GET", "v1/instructions"], ["POST", `v1/prospects/${ID}/outcome`]] as const) {
    assert.equal((await ask(r, OWNER, method, path)).status, 200, path);
  }
  assert.ok(r.calls.every((c) => c.url.startsWith(`${OWNER_RUNNER}/v1/`) && c.headers.authorization === `Bearer ${ENV.WH_API_TOKEN}` && c.headers["x-wh-member"] === OWNER_ID));
  // The owner's own tenant has no Property room: those paths are not passed on from there.
  const n = r.calls.length;
  assert.equal((await ask(r, OWNER, "GET", "v1/property/houses")).status, 404);
  assert.equal(r.calls.length, n);

  // On the client's tenant: the client's runner, the owner's member id THERE, and what an owner does there.
  const c = runners();
  const ownerPaths: ["GET" | "POST", string][] = [
    ["GET", "v1/house"], ["GET", "v1/property/houses"], ["GET", `v1/property/houses/${ID}`], ["GET", "v1/property/decisions"], ["GET", "v1/property/summaries"], ["GET", `v1/outputs/${ID}`],
    ["POST", "v1/property/import?version=fixture-v1"], ["POST", "v1/property/letter-wording"], ["POST", "v1/property/area"], ["POST", `v1/property/houses/${ID}/agent`], ["POST", `v1/property/houses/${ID}/messages`],
    ["POST", `v1/property/houses/${ID}/letters`], ["POST", `v1/property/messages/${ID}`], ["POST", `v1/property/letters/${ID}`], ["GET", `v1/property/letters/${ID}/pdf`],
    ["POST", "v1/property/suppressions"], ["POST", "v1/kill-switch"], ["GET", `v1/rooms/${room}/approvals`], ["POST", `v1/rooms/${room}/run`],
    ["GET", "v1/property/settings"], ["GET", "v1/property/suppressions"], ["POST", `v1/property/houses/${ID}/viewings`], ["POST", `v1/property/viewings/${ID}`],
    ["GET", "v1/property/leads?market=off"], ["GET", "v1/property/leads/counts"], ["GET", "v1/property/letter-batches"], ["POST", "v1/property/letter-batches"], ["GET", `v1/property/letter-batches/${ID}`],
  ];
  for (const [method, path] of ownerPaths) assert.equal((await ask(c, OWNER_ON_CLIENT, method, path)).status, 200, path);
  assert.ok(c.calls.every((call) => call.url.startsWith(`${CLIENT_RUNNER}/v1/`) && call.headers.authorization === `Bearer ${ENV.WH_API_TOKEN_FIXTURE_CLIENT}` && call.headers["x-wh-member"] === OWNER_ON_CLIENT_ID));
  assert.equal(c.calls.find((call) => call.url.includes("/import"))?.url, `${CLIENT_RUNNER}/v1/property/import?version=fixture-v1`, "the list's version goes with it");
  assert.deepEqual(c.toOwner(), []);
  // What is the client's alone is not offered to the owner there (the runner would refuse it in any case), nor the owner's other rooms.
  const m = c.calls.length;
  for (const [method, path] of [["POST", `v1/property/houses/${ID}/decision`], ["POST", `v1/property/messages/${ID}/decision`], ["POST", `v1/property/letters/${ID}/decision`], ["POST", `v1/property/letter-batches/${ID}/decision`], ["POST", "v1/property/leads/import"], ["POST", `v1/approvals/${ID}`], ["POST", "v1/ask"], ["GET", "v1/rooms/salekh-ventures:outreach/followups"], ["POST", "v1/property/templates/offer"], ["POST", "v1/property/templates/offer/reset"], ["POST", "v1/property/settings"], ["POST", "v1/property/templates/letter/confirm"]] as const) {
    assert.equal((await ask(c, OWNER_ON_CLIENT, method, path)).status, 404, path);
  }
  assert.equal(c.calls.length, m);
});

test("bodies: the list import takes up to 1 MB and only from an owner; everything else keeps the small limit; a PDF comes back byte for byte", async () => {
  const r = runners();
  const big = JSON.stringify({ version: "fixture-v1", houses: [], padding: "x".repeat(900 * 1024) });
  assert.equal((await ask(r, OWNER_ON_CLIENT, "POST", "v1/property/import?version=fixture-v1", { body: big })).status, 200);
  assert.equal(r.calls[0]?.body?.length, Buffer.byteLength(big), "passed on whole");
  const tooBig = await ask(r, OWNER_ON_CLIENT, "POST", "v1/property/import?version=fixture-v1", { body: "x".repeat(1100 * 1024) });
  assert.deepEqual([tooBig.status, tooBig.text], [413, JSON.stringify({ reason: "body_too_large" })]);
  assert.equal((await ask(r, OWNER_ON_CLIENT, "POST", "v1/property/letter-wording", { body: "x".repeat(70 * 1024) })).status, 413);
  assert.equal((await ask(r, CLIENT, "POST", `v1/property/messages/${ID}`, { body: "x".repeat(70 * 1024) })).status, 413);
  assert.equal((await ask(r, CLIENT, "POST", "v1/property/import?version=fixture-v1", { body: big })).status, 404, "the import is not the client's");
  assert.equal(r.calls.length, 1);
  // A version that is not a version is not passed on.
  assert.equal((await ask(r, OWNER_ON_CLIENT, "POST", "v1/property/import?version=../../x", { body: "[]" })).status, 404);
  assert.equal(r.calls.at(-1)?.url, `${CLIENT_RUNNER}/v1/property/import?version=fixture-v1`);

  const pdf = await ask(r, CLIENT, "GET", `v1/property/letters/${ID}/pdf`);
  assert.deepEqual([pdf.status, pdf.type], [200, "application/pdf"]);
  assert.deepEqual([...pdf.bytes], [0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x80, 0x0a]);
  // JSON answers stay JSON and are never cached.
  const json = await ask(r, CLIENT, "GET", "v1/property/houses");
  assert.equal(json.type, "application/json");
});

test("a change must come from this site's own pages; a runner that cannot be reached is said plainly", async () => {
  const r = runners();
  const cross = await ask(r, CLIENT, "POST", `v1/property/houses/${ID}/decision`, { headers: { origin: "https://elsewhere.example.test" } });
  assert.deepEqual([cross.status, cross.text], [403, JSON.stringify({ reason: "bad_origin" })]);
  assert.equal(r.calls.length, 0);
  const down = { ...r, fetcher: (async () => { throw new Error("fixture: connection refused"); }) as unknown as typeof fetch };
  const res = await ask(down, CLIENT, "GET", "v1/property/houses");
  assert.deepEqual([res.status, res.text], [503, JSON.stringify({ reason: "runner_unreachable" })]);
});

test("the owner's own desk: the owner decides there, so the client's routes and the desk's own are theirs; on a client's tenant and for a client they are not", async () => {
  const DESK_RUNNER = "https://desk-runner.example.test";
  const ON_DESK: Identity = { ...OWNER, member: "55555555-5555-4555-8555-555555555555", tenant: "fixture-desk" };
  const env = { ...ENV, HOUSE_DESK_TENANT: "fixture-desk", HOUSE_MEMBERS: JSON.stringify([OWNER, OWNER_ON_CLIENT, CLIENT, ON_DESK]), WH_RUNNER_URL_FIXTURE_DESK: DESK_RUNNER, WH_API_TOKEN_FIXTURE_DESK: "fixture-desk-token-cccccccccccccccccccccccc" };
  const r = runners();
  const DESK_PATHS: ["GET" | "POST", string][] = [["GET", "v1/property/desk"], ["POST", `v1/property/houses/${ID}/grade`], ["POST", `v1/property/houses/${ID}/checks`]];
  for (const [method, path] of [...DESK_PATHS, ...CLIENT_PATHS, ["POST", "v1/property/import?version=fixture-v1"] as ["POST", string], ["POST", "v1/property/area"] as ["POST", string]]) {
    const before = r.calls.length;
    const res = await ask(r, ON_DESK, method, path, { env });
    assert.equal(res.status, 200, `${method} ${path}`);
    const call = r.calls[before] as Call;
    assert.ok(call.url.startsWith(DESK_RUNNER), `${method} ${path} goes to the desk's own runner`);
    assert.equal(call.headers["x-wh-member"], ON_DESK.member);
    assert.equal(call.headers.authorization, "Bearer fixture-desk-token-cccccccccccccccccccccccc");
  }
  // The desk's routes are nobody else's: not the owner's on a client's tenant, not a client's, not the owner's own house.
  for (const who of [OWNER_ON_CLIENT, CLIENT, OWNER]) for (const [method, path] of DESK_PATHS) assert.equal((await ask(r, who, method, path, { env })).status, 404, `${who.role} on ${who.tenant}: ${method} ${path}`);
  // The read-back of the quick checks is asked of the runner directly, with its token: never through the site, not even on the desk.
  for (const who of [ON_DESK, OWNER_ON_CLIENT, CLIENT, OWNER]) assert.equal((await ask(r, who, "GET", "v1/property/checks", { env })).status, 404, `${who.role} on ${who.tenant}: the read-back`);
  // The owner on a client's tenant still cannot decide for the client, desk or no desk.
  assert.equal((await ask(r, OWNER_ON_CLIENT, "POST", `v1/property/houses/${ID}/decision`, { env })).status, 404);
  // With no desk named, the same tenant is an ordinary client's tenant to the owner.
  const plain = { ...env, HOUSE_DESK_TENANT: undefined };
  assert.equal((await ask(r, ON_DESK, "GET", "v1/property/desk", { env: plain })).status, 404);
  assert.equal((await ask(r, ON_DESK, "POST", `v1/property/houses/${ID}/decision`, { env: plain })).status, 404);
  // The owner's own house can never be named as the desk.
  assert.equal((await ask(r, OWNER, "GET", "v1/property/desk", { env: { ...env, HOUSE_DESK_TENANT: "fixture-owner" } })).status, 404);
  assert.equal(r.toOwner().length, 0, "nothing of the desk's reached the owner's own runner");
});
