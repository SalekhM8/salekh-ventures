// Self-serve sign-up, in the owner's house: pending until the owner attaches the address to a client's tenant.
// Every name, address and id here is a TEST FIXTURE. Nobody here is real.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { openHarness, rows } from "./helpers.js";
import { makeHouse } from "./house-helpers.js";
import { openClientDb } from "./property-helpers.js";
import { MAX_LINKS_PER_ADDRESS_PER_DAY, MAX_NEW_ACCOUNTS_PER_DAY } from "../dist/accounts.js";

const h = openHarness();
const db = openClientDb("accounts");
const open = [];
before(() => db.setup());
after(async () => {
  await Promise.all(open.map((x) => x.close()));
  await db.close();
  await h.close();
});
const MEMBER = "33333333-3333-4333-8333-333333333333";

async function house() {
  const x = await makeHouse(h);
  open.push(x);
  const signup = (email, name) => x.call("POST", "/v1/accounts/signup", { email, ...(name === undefined ? {} : { name }) });
  const lookup = async (email) => (await x.call("POST", "/v1/accounts/lookup", { email })).body;
  const list = async () => (await x.call("GET", "/v1/accounts")).body.accounts;
  return { x, signup, lookup, list };
}

test("a new address becomes a pending account that maps to nothing; the owner approves it onto one tenant as one member; a revoke takes effect at once", async () => {
  const { x, signup, lookup, list } = await house();
  assert.deepEqual(await lookup("new@fixture-client.example.test"), { status: "unknown" });
  const first = await signup(" New@Fixture-Client.example.test ", "  Fixture   Client ");
  assert.deepEqual([first.status, first.body], [200, { status: "pending", send: true }]);
  assert.deepEqual(await lookup("new@fixture-client.example.test"), { status: "pending" });
  let [account] = await list();
  assert.deepEqual([account.email, account.name, account.status, account.verified, account.tenant, account.member], ["new@fixture-client.example.test", "Fixture Client", "pending", false, null, null]);
  // Opening the emailed link is what shows the address is theirs.
  assert.deepEqual((await x.call("POST", "/v1/accounts/verified", { email: "new@fixture-client.example.test" })).body, { ok: true });
  assert.equal((await list())[0].verified, true);

  // Approval needs a tenant and a member id, and an address that has been shown to be theirs.
  const approve = (id, body) => x.call("POST", `/v1/accounts/${id}/approve`, body);
  for (const bad of [{}, { tenant: "fixture-client" }, { tenant: "Fixture Client", member: MEMBER }, { tenant: "fixture-client", member: "not-an-id" }]) assert.equal((await approve(account.id, bad)).status, 422, JSON.stringify(bad));
  assert.equal((await approve(randomUUID(), { tenant: "fixture-client", member: MEMBER })).status, 404);
  const unverified = await signup("unverified@fixture-client.example.test", "Fixture Other");
  assert.equal(unverified.body.status, "pending");
  const other = (await list()).find((a) => a.email === "unverified@fixture-client.example.test");
  assert.deepEqual((await approve(other.id, { tenant: "fixture-client", member: MEMBER })).body, { reason: "address_not_verified" });

  const done = await approve(account.id, { tenant: "fixture-client", member: MEMBER });
  assert.deepEqual([done.status, done.body.account.status, done.body.account.tenant, done.body.account.member], [200, "approved", "fixture-client", MEMBER]);
  assert.deepEqual(await lookup("NEW@fixture-client.example.test"), { status: "approved", tenant: "fixture-client", member: MEMBER });
  // Asking for a link again, once approved: the answer carries the mapping, and one tenant only.
  assert.deepEqual((await signup("new@fixture-client.example.test")).body, { status: "approved", send: true, tenant: "fixture-client", member: MEMBER });
  const [stored] = await rows(h, "select status, to_tenant, to_member, decided_by from house_accounts where account_id = $1", [account.id]);
  assert.deepEqual(stored, { status: "approved", to_tenant: "fixture-client", to_member: MEMBER, decided_by: x.w.ownerId });

  // Revoked: at once, for the lookup the proxy makes on every request, and for any new link.
  assert.equal((await x.call("POST", `/v1/accounts/${account.id}/revoke`, {})).body.account.status, "revoked");
  assert.deepEqual(await lookup("new@fixture-client.example.test"), { status: "revoked" });
  assert.deepEqual((await signup("new@fixture-client.example.test", "Fixture Client")).body, { status: "revoked", send: false });
  // The owner may approve it again, onto another tenant: the mapping is then that one and only that one.
  await approve(account.id, { tenant: "fixture-other", member: MEMBER });
  assert.deepEqual(await lookup("new@fixture-client.example.test"), { status: "approved", tenant: "fixture-other", member: MEMBER });
  // Nothing of an address or a name is in an event or in the house snapshot.
  const leaked = /fixture-client\.example|Fixture Client/;
  assert.ok(!leaked.test(JSON.stringify(await rows(h, "select summary, payload from events where tenant_id = $1", [x.w.tenantId]))));
  assert.ok(!leaked.test(JSON.stringify((await x.call("GET", "/v1/house")).body)));
  for (const bad of ["not an address", "", null, 5, "x".repeat(300)]) assert.equal((await x.call("POST", "/v1/accounts/signup", { email: bad })).status, 422);
});

test("the form cannot be used to send mail to strangers again and again: a cap per address per day, and a cap on new accounts per day", async () => {
  const { signup, list, x } = await house();
  const sends = [];
  for (let i = 0; i < MAX_LINKS_PER_ADDRESS_PER_DAY + 2; i += 1) sends.push((await signup("stranger@fixture-elsewhere.example.test", "Fixture Stranger")).body.send);
  assert.deepEqual(sends, [...Array(MAX_LINKS_PER_ADDRESS_PER_DAY).fill(true), false, false]);
  assert.equal((await list()).length, 1, "one account, however many times it was asked for");
  // Tomorrow that address may ask again.
  x.w.clock.advance(25 * 60 * 60 * 1000);
  assert.equal((await signup("stranger@fixture-elsewhere.example.test")).body.send, true);
  // New addresses: only so many new accounts a day. After that a new address gets no account and no link, and the answer is the same shape.
  let made = 0;
  for (let i = 0; i < MAX_NEW_ACCOUNTS_PER_DAY + 3; i += 1) {
    const r = await signup(`fixture-${i}@fixture-flood.example.test`, "Fixture Flood");
    assert.deepEqual(Object.keys(r.body).sort(), ["send", "status"]);
    if (r.body.send) made += 1;
  }
  assert.equal(made, MAX_NEW_ACCOUNTS_PER_DAY);
  assert.equal((await list()).length, 1 + MAX_NEW_ACCOUNTS_PER_DAY);
  // Only a hash of an address is kept in the record of requests.
  const kept = await rows(h, "select email_hash from house_signups where tenant_id = $1 limit 3", [x.w.tenantId]);
  assert.ok(kept.every((k) => /^[0-9a-f]{64}$/.test(k.email_hash)));
});

test("accounts live in the owner's house only: a client's runner has no such routes", async () => {
  const client = await db.newClient();
  const s = await db.serve(client);
  for (const [method, route, body] of [["GET", "/v1/accounts"], ["POST", "/v1/accounts/signup", { email: "new@fixture-client.example.test" }], ["POST", "/v1/accounts/lookup", { email: "new@fixture-client.example.test" }], ["POST", `/v1/accounts/${randomUUID()}/approve`, { tenant: "fixture-client", member: MEMBER }]]) {
    for (const as of ["client", "owner"]) assert.equal((await s.call(method, route, body, { as })).status, 404, `${route} as ${as}`);
  }
  assert.equal((await db.rows("select count(*)::int as n from house_accounts"))[0].n, 0);
});
