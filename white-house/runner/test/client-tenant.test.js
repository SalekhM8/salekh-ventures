// A client's tenant: the property-client profile at start, and who is signed in on every call.
// Its own throwaway database. Every name, address and figure here is a TEST FIXTURE: no person here is real.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { adminUrl, control, serverUrl } from "./helpers.js";
import { openClientDb, PASSWORDS } from "./property-helpers.js";
import { BOOTSTRAP_FAILED, bootstrapFromEnv } from "../dist/bootstrap.js";
import { dummyAction, propertyActions } from "../dist/control/action-types.js";
import { clientProfileProblems, OWNER_ONLY_ENV, profileFromEnv, propertyModeFromEnv } from "../dist/profile.js";

const db = openClientDb("tenant");
before(() => db.setup());
after(() => db.close());

const TENANT = "7d2f6a10-3b4c-4e9d-8a51-6c0e9f1b2d33"; // fixture
const current = async (kind, key) => (await db.rows(
  "select value, version, reason from config_versions where tenant_id = $1 and kind = $2 and key = $3 order by version desc limit 1", [TENANT, kind, key]))[0];

test("the property-client profile: one floor with one Property room, the client as approver, the owner with no approval rights, and nothing of outreach", async () => {
  const first = await db.boot({ tenantId: TENANT });
  assert.equal(first.tenantId, TENANT);
  const counts = async () => (await db.rows(
    `select (select count(*)::int from tenants) as tenants, (select count(*)::int from businesses) as floors, (select count(*)::int from members) as members,
            (select count(*)::int from config_versions) as config, (select count(*)::int from suppressions) as suppressions,
            (select count(*)::int from config_versions where key like 'outreach%' or key like 'enquir%' or key like 'followup%') as outreach,
            (select count(*)::int from config_versions where kind = 'setting') as settings`))[0];
  const one = await counts();
  assert.deepEqual([one.tenants, one.floors, one.members, one.outreach, one.settings, one.suppressions], [1, 1, 2, 0, 0, 0]);
  assert.deepEqual(await db.rows("select slug, name, departments, status from businesses"), [{ slug: "fixture-client-property", name: "Property", departments: ["property"], status: "active" }]);
  assert.deepEqual(await db.rows("select display_name, email, role, may_approve, status from members order by role"), [
    { display_name: "Fixture Client", email: "client@fixture-client.example.test", role: "approver", may_approve: true, status: "active" },
    { display_name: "Fixture Operator", email: "operator@fixture-operator.example.test", role: "owner", may_approve: false, status: "active" },
  ]);
  // Rung 2 for all three actions: each needs the client's yes. Caps for emails and letters; none for titles until the owner sets one.
  for (const type of propertyActions) assert.deepEqual((await current("rung", type.name)).value, { rung: 2 }, type.name);
  assert.equal((await current("cap", "agent_emails_per_day")).value.limit, 5);
  assert.equal((await current("cap", "letters_per_day")).value.limit, 5);
  assert.equal(await current("cap", "title_pence_per_day"), undefined, "no money cap is invented: buying a title is refused until one is set");
  // The weekly summary: Friday at 08:00, in the tenant's time zone.
  assert.deepEqual((await current("schedule", "property")).value, { live: true, runs: "weekly", daily_at: "08:00", days: [5] });
  assert.ok(Number.isFinite((await current("budget", "property")).value.daily_limit_gbp));
  assert.equal((await db.rows("select timezone from tenants"))[0].timezone, "Europe/London");

  // A client's database is closed to every login but its own three: a login from anywhere else on the same server cannot connect.
  const stranger = "wh_proptenant_stranger";
  const server = new pg.Client({ connectionString: adminUrl("postgres") });
  await server.connect();
  try {
    await server.query(`drop role if exists ${stranger}`);
    await server.query(`create role ${stranger} login password 'fixture-stranger-password'`);
    const url = new URL(serverUrl());
    url.username = stranger;
    url.password = "fixture-stranger-password";
    url.pathname = `/${db.database}`;
    const knock = new pg.Client({ connectionString: url.toString() });
    await assert.rejects(knock.connect(), (err) => err.code === "42501", "permission denied for the database");
    await knock.end().catch(() => undefined);
    url.pathname = "/postgres";
    const elsewhere = new pg.Client({ connectionString: url.toString() });
    await elsewhere.connect(); // the same login can connect where nothing was closed: it is the client's database that refuses it
    await elsewhere.end();
  } finally {
    await server.query(`drop role if exists ${stranger}`);
    await server.end();
  }

  // A second start changes nothing.
  await db.boot({ tenantId: TENANT, clientName: "Somebody Else", clientEmail: "client@fixture-client.example.test" });
  assert.deepEqual(await counts(), one);
  assert.equal((await db.rows("select display_name from members where role = 'approver'"))[0].display_name, "Fixture Client", "what is there is never changed by a start");
});

test("the profile's checks at start: the client is named, the slug is the client's own, a house's tenant is never turned into a client's", async () => {
  const fails = (over, pattern) => assert.rejects(db.boot({ tenantId: randomUUID(), tenantSlug: `fixture-${randomUUID().slice(0, 8)}`, ...over }), pattern);
  await fails({ clientName: "" }, /WH_CLIENT_NAME/);
  await fails({ clientEmail: undefined }, /WH_CLIENT_EMAIL/);
  await fails({ clientEmail: "not-an-address" }, /WH_CLIENT_EMAIL/);
  await fails({ clientEmail: "operator@fixture-operator.example.test" }, /same person/);
  await fails({ profile: "something-else" }, /profile/);
  assert.equal((await db.rows("select count(*)::int as n from tenants"))[0].n, 1, "a start that fails leaves nothing behind");
  // A tenant set up as a house (the default profile) is refused as a client, and the other way round.
  const house = randomUUID();
  await db.boot({ tenantId: house, tenantSlug: "fixture-house", profile: "house" });
  assert.equal((await db.rows("select count(*)::int as n from businesses where tenant_id = $1", [house]))[0].n, 4, "the default profile seeds the four floors, as before");
  assert.equal((await db.rows("select may_approve from members where tenant_id = $1", [house]))[0].may_approve, true, "and its owner approves, as before");
  await assert.rejects(db.boot({ tenantId: house, tenantSlug: "fixture-house" }), /already set up as a house/);
  await assert.rejects(db.boot({ tenantId: TENANT, profile: "house" }), /already set up for a client/);
});

test("from the environment: the profile and the mode are read strictly, and a client's service refuses to start with any of the owner's variables", async () => {
  assert.equal(profileFromEnv({}), "house");
  assert.equal(profileFromEnv({ WH_TENANT_PROFILE: "house" }), "house");
  assert.equal(profileFromEnv({ WH_TENANT_PROFILE: "property-client" }), "property-client");
  assert.throws(() => profileFromEnv({ WH_TENANT_PROFILE: "Property-Client " }), /WH_TENANT_PROFILE/);
  assert.equal(propertyModeFromEnv({}), "dry_run", "dry run is the default");
  assert.equal(propertyModeFromEnv({ WH_PROPERTY_MODE: "dry_run" }), "dry_run");
  assert.equal(propertyModeFromEnv({ WH_PROPERTY_MODE: "live" }), "live");
  for (const wrong of ["LIVE", "true", "1", "on", " live", ""]) assert.throws(() => propertyModeFromEnv({ WH_PROPERTY_MODE: wrong }), /WH_PROPERTY_MODE/, wrong);

  const good = {
    WH_TENANT_PROFILE: "property-client", WH_TENANT_SLUG: "fixture-envclient", WH_TENANT_NAME: "Fixture Env Client", WH_REQUIRE_MEMBER: "1",
    WH_CLIENT_NAME: "Fixture Client", WH_CLIENT_EMAIL: "client@fixture-client.example.test", WH_API_TOKEN: "x".repeat(40),
  };
  assert.deepEqual(clientProfileProblems(good), []);
  for (const name of OWNER_ONLY_ENV) assert.ok(clientProfileProblems({ ...good, [name]: "fixture-value" }).some((p) => p.includes(name)), name);
  assert.ok(clientProfileProblems({ ...good, ANTHROPIC_API_KEY_SALEKH: "fixture-value" }).some((p) => p.includes("ANTHROPIC_API_KEY_SALEKH")), "no model key at all on a client's service in version one");
  assert.ok(clientProfileProblems({ ...good, WH_TENANT_SLUG: undefined }).some((p) => p.includes("WH_TENANT_SLUG")), "the slug is never left to default to the owner's");
  assert.ok(clientProfileProblems({ ...good, WH_REQUIRE_MEMBER: undefined }).some((p) => p.includes("WH_REQUIRE_MEMBER")));
  assert.ok(clientProfileProblems({ ...good, WH_ROLE: "standby" }).length === 0);
  // The message names variables, never their values.
  assert.ok(!clientProfileProblems({ ...good, GOOGLE_PLACES_API_KEY: "fixture-secret-value" }).join(" ").includes("fixture-secret-value"));
  for (const name of ["TEST_MAILBOX_ADDRESS", "TEST_MAILBOX_APP_PASSWORD", "GOOGLE_PLACES_API_KEY", "POSTHOG_PERSONAL_API_KEY", "COMPANIES_HOUSE_API_KEY"]) assert.ok(OWNER_ONLY_ENV.includes(name), name);

  // The setup step itself refuses, before it touches the database.
  const env = {
    ...good, DATABASE_URL_ADMIN: db.adminUrl, WH_TENANT_ID: randomUUID(), WH_DB_ROLE_PREFIX: db.prefix,
    WH_DB_PASSWORD_AGENT: PASSWORDS.agent, WH_DB_PASSWORD_GATEWAY: PASSWORDS.gateway, WH_DB_PASSWORD_UI: PASSWORDS.ui,
    WH_OWNER_NAME: "Fixture Operator", WH_OWNER_EMAIL: "operator@fixture-operator.example.test",
  };
  const lines = [];
  const refused = await bootstrapFromEnv({ ...env, GOOGLE_PLACES_API_KEY: "fixture-secret-value" }, (l) => lines.push(l)).then(() => null, (e) => e);
  assert.ok(refused instanceof Error && refused.message.startsWith(BOOTSTRAP_FAILED));
  assert.match(refused.message, /GOOGLE_PLACES_API_KEY/);
  assert.ok(!refused.message.includes("fixture-secret-value"));
  assert.equal((await db.rows("select count(*)::int as n from tenants where tenant_id = $1", [env.WH_TENANT_ID]))[0].n, 0);
  const noClient = await bootstrapFromEnv({ ...env, WH_CLIENT_EMAIL: undefined }, () => undefined).then(() => null, (e) => e);
  assert.match(noClient.message, /WH_CLIENT_EMAIL/);
  // And with a clean environment it sets the client up.
  const done = await bootstrapFromEnv(env, (l) => lines.push(l));
  assert.equal(done.tenantId, env.WH_TENANT_ID);
  assert.match(lines.at(-2), /property client/);
  assert.match(lines.at(-1), /^members of this tenant: owner [0-9a-f-]{36}, client [0-9a-f-]{36}$/);
  assert.deepEqual(await db.rows("select slug from businesses where tenant_id = $1", [env.WH_TENANT_ID]), [{ slug: "fixture-envclient-property" }]);
});

test("member identity: with it required, every call needs an active member of this tenant, and nobody else's will do", async () => {
  const client = await db.newClient();
  const other = await db.newClient();
  const s = await db.serve(client);
  assert.equal((await s.call("GET", "/v1/house")).status, 200);
  assert.equal((await s.call("GET", "/v1/house", undefined, { as: "owner" })).status, 200);
  for (const [why, as] of [["no member", null], ["not an id", "the-owner"], ["an id nobody has", randomUUID()], ["another tenant's member", other.clientId], ["another tenant's owner", other.ownerId]]) {
    const r = await s.call("GET", "/v1/house", undefined, { as });
    assert.deepEqual([r.status, r.body], [401, { error: "unauthorised" }], why);
  }
  // A member who has been switched off is nobody.
  await db.rows("update members set status = 'disabled' where member_id = $1", [client.clientId]);
  assert.equal((await s.call("GET", "/v1/house")).status, 401);
  await db.rows("update members set status = 'active' where member_id = $1", [client.clientId]);
  // The token still comes first: a good member with a bad token is 401, and the health check needs neither.
  assert.equal((await s.call("GET", "/v1/house", undefined, { token: "wrong" })).status, 401);
  assert.equal((await fetch(`${s.base}/health`)).status, 200);
  // The client sees one room, and it is theirs.
  const house = (await s.call("GET", "/v1/house")).body;
  assert.deepEqual(house.rooms.map((r) => r.id), [client.room]);
});

test("member identity: a yes is recorded as the member who gave it; the owner of a client's tenant cannot give one", async () => {
  const client = await db.newClient();
  // A dummy action stands in for a real one here, at rung 2 on the client's floor.
  const registry = control.createActionTypeRegistry([dummyAction]);
  const connector = control.createDummyConnector();
  const s = await db.serve(client, { actionTypes: registry, connectors: { dummy: connector } });
  await db.rows(
    `insert into config_versions (tenant_id, business_id, kind, key, value, version, changed_by_kind, reason) values
       ($1, $2, 'rung', 'dummy.action', '{"rung": 2}', 1, 'system', 'test fixture'), ($1, $2, 'cap', 'dummy_units_per_day', '{"limit": 10}', 1, 'system', 'test fixture')`,
    [client.tenantId, client.businessId]);
  const submit = () => s.runtime.gateway.submit({
    tenantId: client.tenantId, businessId: client.businessId, department: "property", actionType: "dummy.action",
    payload: { target: "fixture-target", units: 1 }, reason: "test fixture reason", actionKey: `fixture-${randomUUID()}`,
  });
  const waiting = await submit();
  assert.equal(waiting.outcome, "waiting_approval");

  const byOwner = await s.call("POST", `/v1/approvals/${waiting.approvalId}`, { decision: "approve", payloadHash: waiting.payloadHash }, { as: "owner" });
  assert.deepEqual([byOwner.status, byOwner.body], [200, { status: "refused", reason: "wrong_account" }]);
  assert.equal(connector.executions.length, 0);
  assert.equal((await db.rows("select status from approvals where approval_id = $1", [waiting.approvalId]))[0].status, "pending", "the owner's answer changed nothing");
  // Nor can the owner reject it: the client's approvals are the client's.
  const noByOwner = await s.call("POST", `/v1/approvals/${waiting.approvalId}`, { decision: "reject" }, { as: "owner" });
  assert.deepEqual(noByOwner.body, { status: "refused", reason: "wrong_account" });

  const byClient = await s.call("POST", `/v1/approvals/${waiting.approvalId}`, { decision: "approve", payloadHash: waiting.payloadHash });
  assert.deepEqual([byClient.status, byClient.body], [200, { status: "approved" }]);
  assert.equal(connector.executions.length, 1);
  assert.deepEqual(await db.rows("select status, decided_by from approvals where approval_id = $1", [waiting.approvalId]), [{ status: "approved", decided_by: client.clientId }]);

  // The batch route goes through the same check.
  const second = await submit();
  const batch = await s.call("POST", "/v1/approvals/batch", { decisions: [{ id: second.approvalId, decision: "approve", payloadHash: second.payloadHash }] }, { as: "owner" });
  assert.deepEqual(batch.body.results.map((r) => [r.status, r.reason]), [["refused", "wrong_account"]]);
  assert.equal(connector.executions.length, 1);

  // What only an owner may do stays the owner's: the client can stop everything, but cannot start it again.
  assert.equal((await s.call("POST", "/v1/kill-switch", { on: true })).body.killSwitch.global, true);
  const resume = await s.call("POST", "/v1/kill-switch", { on: false });
  assert.deepEqual([resume.status, resume.body], [403, { reason: "not_permitted" }]);
  assert.equal((await s.call("POST", "/v1/kill-switch", { on: false }, { as: "owner" })).body.killSwitch.global, false);
  const who = await db.rows("select changed_by_member from config_versions where tenant_id = $1 and kind = 'kill_switch' order by version", [client.tenantId]);
  assert.deepEqual(who.map((r) => r.changed_by_member), [client.clientId, client.ownerId], "each change is in the name of the member who made it");
});

test("with member identity not required (the default), the header is ignored and the API acts as the first owner, as before", async () => {
  const client = await db.newClient();
  const s = await db.serve(client, { requireMember: false });
  for (const as of [null, "not-an-id", randomUUID()]) assert.equal((await s.call("GET", "/v1/house", undefined, { as })).status, 200);
  await s.call("POST", "/v1/kill-switch", { on: true }, { as: "client" });
  const who = await db.rows("select changed_by_member from config_versions where tenant_id = $1 and kind = 'kill_switch'", [client.tenantId]);
  assert.deepEqual(who.map((r) => r.changed_by_member), [client.ownerId], "recorded as the owner, whatever the header said");
});

