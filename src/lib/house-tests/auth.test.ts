// Sign-in for the house: who a token is for is inside its signature.
// Every address, id, secret and name here is a TEST FIXTURE. Nobody here is real.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { checkLinkToken, checkSession, makeLinkToken, makeSession, mayUseLiveHouse, sessionForTenant, type Identity } from "../houseAuth";
import { identitiesFor, ownerTenant, parseMembers, runnerFor } from "../houseMembers";
import { createLinkLimiter, DEFAULT_SITE, planSignInLink, siteBase } from "../houseSignIn";

const SECRET = "fixture-session-secret-0123456789abcdef";
const OTHER_SECRET = "fixture-other-secret-0123456789abcdef!!";
const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const OWNER_ON_CLIENT_ID = "22222222-2222-4222-8222-222222222222";
const CLIENT_ID = "33333333-3333-4333-8333-333333333333";
const OWNER: Identity = { email: "operator@fixture-operator.example.test", member: OWNER_ID, tenant: "fixture-owner", role: "owner" };
const CLIENT: Identity = { email: "client@fixture-client.example.test", member: CLIENT_ID, tenant: "fixture-client", role: "client" };
const MEMBERS = JSON.stringify([
  OWNER,
  { email: "Operator@Fixture-Operator.example.test", member: OWNER_ON_CLIENT_ID, tenant: "fixture-client", role: "owner" },
  CLIENT,
]);
const ENV = { HOUSE_SESSION_SECRET: SECRET, HOUSE_MEMBERS: MEMBERS, HOUSE_OWNER_TENANT: "fixture-owner" };
const at = (now: number, env: Record<string, string | undefined> = ENV) => ({ env, now });
const T0 = Date.UTC(2026, 11, 2, 10, 0, 0);

/** Change one field of a token's payload and leave its signature as it was. */
function tamper(token: string, change: (payload: Record<string, unknown>) => void): string {
  const [version, body, sig] = token.split(".");
  const payload = JSON.parse(Buffer.from(body as string, "base64url").toString("utf8")) as Record<string, unknown>;
  change(payload);
  return `${version}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${sig}`;
}

test("a link token made for the client yields the client's session and nobody else's", () => {
  const link = makeLinkToken(CLIENT, at(T0)) as string;
  assert.deepEqual(checkLinkToken(link, at(T0 + 60_000)), CLIENT);
  const session = makeSession(checkLinkToken(link, at(T0)) as Identity, at(T0)) as string;
  assert.deepEqual(checkSession(session, at(T0 + 86_400_000)), CLIENT);
  // The owner's link gives the owner's session.
  assert.deepEqual(checkSession(makeSession(OWNER, at(T0)), at(T0)), OWNER);
  // A link is not a session and a session is not a link, though both are signed with the same secret.
  assert.equal(checkSession(link, at(T0)), null);
  assert.equal(checkLinkToken(session, at(T0)), null);
  // A link works for 15 minutes; a session for 30 days.
  assert.deepEqual(checkLinkToken(link, at(T0 + 14 * 60_000)), CLIENT);
  assert.equal(checkLinkToken(link, at(T0 + 15 * 60_000 + 1000)), null);
  assert.deepEqual(checkSession(session, at(T0 + 29 * 86_400_000)), CLIENT);
  assert.equal(checkSession(session, at(T0 + 30 * 86_400_000 + 1000)), null);
});

test("changing the tenant, the member, the role, the address or the expiry in a token breaks its signature", () => {
  for (const make of [makeLinkToken, makeSession]) {
    const check = make === makeLinkToken ? checkLinkToken : checkSession;
    const token = make(CLIENT, at(T0)) as string;
    assert.deepEqual(check(token, at(T0)), CLIENT);
    const changes: [string, (p: Record<string, unknown>) => void][] = [
      ["tenant", (p) => { p.t = "fixture-owner"; }],
      ["member", (p) => { p.m = OWNER_ID; }],
      ["role", (p) => { p.r = "owner"; }],
      ["address", (p) => { p.a = OWNER.email; }],
      ["expiry", (p) => { p.e = Number(p.e) + 86_400; }],
      ["everything, into the owner", (p) => { p.t = OWNER.tenant; p.m = OWNER.member; p.r = "owner"; p.a = OWNER.email; }],
    ];
    for (const [what, change] of changes) assert.equal(check(tamper(token, change), at(T0)), null, what);
    // The owner's payload under the client's signature, and the reverse.
    const owners = make(OWNER, at(T0)) as string;
    const [v, ownerBody] = owners.split(".");
    assert.equal(check(`${v}.${ownerBody}.${token.split(".")[2]}`, at(T0)), null);
    // Signed with another secret, cut short, padded, or not a token at all.
    assert.equal(check(make(CLIENT, at(T0, { ...ENV, HOUSE_SESSION_SECRET: OTHER_SECRET })), at(T0)), null);
    for (const junk of [null, undefined, "", "v2", "v2..", `${token}.x`, token.slice(0, -2), `v1.${token.split(".").slice(1).join(".")}`, "a.b.c"]) assert.equal(check(junk, at(T0)), null, String(junk));
  }
});

test("a session from before tokens carried an identity is no longer accepted: it names nobody", () => {
  // The old shape was "<expires>.<signature over kind.expires>". It cannot be told whose it was, so it is refused, and
  // the owner signs in again once. (Recorded in DECISIONS.md: the safer of the two choices.)
  const expires = Math.floor(T0 / 1000) + 86_400;
  const old = `${expires}.${createHmac("sha256", SECRET).update(`session.${expires}`).digest("base64url")}`;
  assert.equal(checkSession(old, at(T0)), null);
  assert.equal(checkLinkToken(`${expires}.${createHmac("sha256", SECRET).update(`link.${expires}`).digest("base64url")}`, at(T0)), null);
});

test("with no secret, or a short one, nothing can be made and nothing is accepted", () => {
  for (const secret of [undefined, "", "short"]) {
    const env = { ...ENV, HOUSE_SESSION_SECRET: secret };
    assert.equal(makeLinkToken(CLIENT, at(T0, env)), null);
    assert.equal(makeSession(CLIENT, at(T0, env)), null);
    assert.equal(checkSession(makeSession(CLIENT, at(T0)), at(T0, env)), null);
  }
  // An identity that is not well formed is never signed.
  for (const bad of [{ ...CLIENT, tenant: "Fixture Client" }, { ...CLIENT, member: "not-an-id" }, { ...CLIENT, role: "admin" }, { ...CLIENT, member: null }, { ...CLIENT, email: "" }]) {
    assert.equal(makeSession(bad as Identity, at(T0)), null, JSON.stringify(bad));
  }
});

test("who may sign in: only the addresses in HOUSE_MEMBERS, each with its own member id, tenant and role", () => {
  assert.equal(ownerTenant(ENV), "fixture-owner");
  assert.deepEqual(identitiesFor("client@fixture-client.example.test", ENV), [CLIENT]);
  assert.deepEqual(identitiesFor("  CLIENT@fixture-client.example.test ", ENV), [CLIENT], "however it is typed");
  // The owner is on both tenants, as a different member of each. Their own tenant comes first.
  assert.deepEqual(identitiesFor(OWNER.email, ENV).map((i) => [i.tenant, i.member, i.role]), [["fixture-owner", OWNER_ID, "owner"], ["fixture-client", OWNER_ON_CLIENT_ID, "owner"]]);
  for (const stranger of ["stranger@fixture-elsewhere.example.test", "", "client@fixture-client.example.test.evil.test", "client", null, undefined, 5]) {
    assert.deepEqual(identitiesFor(stranger as string, ENV), [], String(stranger));
  }
  // A list that cannot be read lets nobody in. It never falls back to anything.
  for (const bad of ["not json", "{}", JSON.stringify([{ email: "x" }]), JSON.stringify([{ ...CLIENT, member: null }]), JSON.stringify([{ ...CLIENT, role: "admin" }]),
    JSON.stringify([{ ...CLIENT, tenant: "fixture-owner" }]), JSON.stringify([CLIENT, { ...CLIENT, member: OWNER_ID }])]) {
    assert.equal(parseMembers({ ...ENV, HOUSE_MEMBERS: bad }).size, 0, bad);
  }
  // Before the list is set at all, the one owner address still works, on the owner's own tenant only (as it did before).
  const legacy = { HOUSE_SESSION_SECRET: SECRET, HOUSE_OWNER_EMAIL: "operator@fixture-operator.example.test" };
  assert.deepEqual(identitiesFor("operator@fixture-operator.example.test", legacy), [{ email: "operator@fixture-operator.example.test", member: null, tenant: "salekh", role: "owner" }]);
  assert.deepEqual(identitiesFor(CLIENT.email, legacy), []);
});

test("asking for a link: an address on the list gets one for itself; any other address gets nothing; one a minute per address", () => {
  const site = "https://house.example.test";
  const limiter = createLinkLimiter();
  const ask = (email: unknown, now: number) => planSignInLink(email, { env: ENV, now, limiter, site });
  const sent = ask("Client@fixture-client.example.test", T0);
  assert.ok(sent);
  assert.equal(sent.to, "client@fixture-client.example.test");
  const token = new URL(sent.link).searchParams.get("t");
  assert.equal(new URL(sent.link).origin + new URL(sent.link).pathname, `${site}/api/house-auth/verify`);
  assert.deepEqual(checkLinkToken(token, at(T0)), CLIENT, "the link is for the address it is sent to, and for nobody else");
  // One a minute for that address, whoever asks; another address is not held up by it.
  assert.equal(ask("client@fixture-client.example.test", T0 + 30_000), null);
  assert.equal(ask(" CLIENT@FIXTURE-CLIENT.example.test", T0 + 59_000), null);
  const owners = ask(OWNER.email, T0 + 30_000);
  assert.deepEqual(checkLinkToken(new URL((owners as { link: string }).link).searchParams.get("t"), at(T0 + 30_000)), OWNER, "the owner's link opens the owner's own tenant");
  assert.ok(ask("client@fixture-client.example.test", T0 + 61_000));
  // Not on the list: nothing is sent, now or a minute later. (The page's answer is the same either way: see the action.)
  for (const stranger of ["stranger@fixture-elsewhere.example.test", "", "not an address", null, undefined, { email: CLIENT.email }, "x".repeat(5000)]) {
    assert.equal(ask(stranger, T0 + 120_000), null, String(stranger));
    assert.equal(ask(stranger, T0 + 300_000), null);
  }
  // The limiter does not grow without end.
  const small = createLinkLimiter(60_000, 3);
  for (let i = 0; i < 50; i += 1) small.allow(`fixture-${i}@example.test`, T0);
  assert.ok(small.size() <= 3);
  // With sign-in not set up, nothing is sent to anyone.
  assert.equal(planSignInLink(CLIENT.email, { env: { ...ENV, HOUSE_SESSION_SECRET: undefined }, now: T0, limiter: createLinkLimiter(), site }), null);
});

test("moving between tenants: only to a tenant the same address is listed for, as the member it is there", () => {
  const session = checkSession(makeSession(OWNER, at(T0)), at(T0)) as Identity;
  assert.deepEqual(sessionForTenant(session, "fixture-client", ENV), { email: OWNER.email, member: OWNER_ON_CLIENT_ID, tenant: "fixture-client", role: "owner" });
  assert.deepEqual(sessionForTenant(session, "fixture-owner", ENV), OWNER);
  assert.equal(sessionForTenant(session, "fixture-nowhere", ENV), null);
  // The client is listed for one tenant and can go nowhere else.
  assert.equal(sessionForTenant(CLIENT, "fixture-owner", ENV), null);
  assert.deepEqual(sessionForTenant(CLIENT, "fixture-client", ENV), CLIENT);
  // Someone taken off the list keeps no way in through this door.
  assert.equal(sessionForTenant(CLIENT, "fixture-client", { ...ENV, HOUSE_MEMBERS: JSON.stringify([OWNER]) }), null);
});

test("each tenant has its own runner address and token; a tenant with none is never given another's", () => {
  const env = { ...ENV, WH_RUNNER_URL: "https://owner-runner.example.test/", WH_API_TOKEN: "fixture-owner-token", WH_RUNNER_URL_FIXTURE_CLIENT: "https://client-runner.example.test", WH_API_TOKEN_FIXTURE_CLIENT: "fixture-client-token" };
  assert.deepEqual(runnerFor("fixture-owner", env), { url: "https://owner-runner.example.test", token: "fixture-owner-token" });
  assert.deepEqual(runnerFor("fixture-client", env), { url: "https://client-runner.example.test", token: "fixture-client-token" });
  assert.equal(runnerFor("fixture-other", env), null);
  assert.equal(runnerFor("fixture-client", { ...env, WH_API_TOKEN_FIXTURE_CLIENT: undefined }), null, "half set is not set");
  assert.equal(runnerFor("Fixture Client", env), null);
  // A client's tenant that was pointed at the owner's runner by mistake is refused.
  assert.equal(runnerFor("fixture-client", { ...env, WH_RUNNER_URL_FIXTURE_CLIENT: "https://owner-runner.example.test" }), null);
  assert.equal(runnerFor("fixture-client", { ...env, WH_API_TOKEN_FIXTURE_CLIENT: "fixture-owner-token" }), null);
});

test("the live house: open on a local development server, otherwise only to a session, and the owner's house only to an owner", () => {
  const session = makeSession(OWNER, at(T0)) as string;
  const clients = makeSession(CLIENT, at(T0)) as string;
  assert.deepEqual(mayUseLiveHouse(session, { env: ENV, now: T0 }), OWNER);
  assert.deepEqual(mayUseLiveHouse(clients, { env: ENV, now: T0 }), CLIENT);
  assert.equal(mayUseLiveHouse(undefined, { env: ENV, now: T0 }), null);
  assert.deepEqual(mayUseLiveHouse(undefined, { env: { ...ENV, NODE_ENV: "development" }, now: T0 }), { email: "", member: null, tenant: "fixture-owner", role: "owner" }, "local development: the owner's own tenant, as before");
});

test("the address a sign-in link is built on comes from configuration, with the live site as the default and for anything that is not a plain https address", () => {
  assert.equal(DEFAULT_SITE, "https://www.salekhventures.com");
  assert.equal(siteBase({}), DEFAULT_SITE);
  assert.equal(siteBase({ HOUSE_SITE_URL: "https://house.example.test" }), "https://house.example.test");
  assert.equal(siteBase({ HOUSE_SITE_URL: " https://house.example.test/ " }), "https://house.example.test");
  assert.equal(siteBase({ HOUSE_SITE_URL: "http://127.0.0.1:3000" }), "http://127.0.0.1:3000", "on this machine, for a local run");
  assert.equal(siteBase({ HOUSE_SITE_URL: "http://localhost:3000/" }), "http://localhost:3000");
  for (const wrong of ["http://house.example.test", "https://house.example.test/sign-in", "https://house.example.test?x=1", "https://user:pw@house.example.test", "javascript:alert(1)", "house.example.test", "ftp://house.example.test", ""]) {
    assert.equal(siteBase({ HOUSE_SITE_URL: wrong }), DEFAULT_SITE, wrong);
  }
  // The link really is built on it.
  const plan = planSignInLink(OWNER.email, { env: ENV, now: T0, limiter: createLinkLimiter(), site: siteBase({ HOUSE_SITE_URL: "https://house.example.test" }) });
  assert.ok(plan?.link.startsWith("https://house.example.test/api/house-auth/verify?t="));
});
