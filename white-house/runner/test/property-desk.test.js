// The sourcing desk: the evidence a lead may carry, the desk's own list, the works a person says a house needs, and
// the owner's own desk (a Property room with no client, where the owner decides). A real Postgres.
// Every address and word here is a TEST FIXTURE: no house or person is real.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { clientProfileProblems, deskFromEnv } from "../dist/profile.js";
import { fixtureLead, openClientDb } from "./property-helpers.js";

const db = openClientDb("desk");
before(() => db.setup());
after(() => db.close());

const EVIDENCE = {
  most_to_pay_levels: [{ label: "Light works", per_m2: 175, works: 14000, max_price: 120000 }, { label: "Full refurbishment", per_m2: 350, works: 28000, max_price: 108000 }, { label: "Heavy works", per_m2: 525, works: 42000, max_price: 96000 }],
  done_up_value: 180000,
  profit_levels: [
    { label: "Light works", works: 14000, profit: 41000, ret: 0.33, low: 14000, high: 68000, stamp_duty: 5000, legal: 3000, selling: 3600, fees: 0 },
    { label: "Full refurbishment", works: 28000, profit: 27000, ret: 0.2, low: 0, high: 54000, stamp_duty: 5000, legal: 3000, selling: 3600, fees: 0 },
    { label: "Heavy works", works: 42000, profit: 13000, ret: 0.09, low: -14000, high: 40000, stamp_duty: 5000, legal: 3000, selling: 3600, fees: 0 },
  ],
  seen_level: "Full refurbishment", street: "Fixture Row", street_sales: [{ d: "2025-03", n: "12", p: 175000 }, { d: "2024-06", n: "Fixture Cottage", p: 168000 }],
};
/** Six houses for sale rated 4, 3, 3, 2, 2, 1 for profit, and four that are not for sale. */
const LEADS = [
  ...[4, 3, 3, 2, 2, 1].map((profit_rating, i) => fixtureLead(i, { market: "on", profit_rating, ...(i === 0 ? EVIDENCE : {}) })),
  ...[6, 7, 8, 9].map((i) => fixtureLead(i, { profit_rating: 3 })),
];

async function room(over) {
  const client = await db.newClient(over);
  const s = await db.serve(client);
  const who = over?.desk ? "owner" : "client";
  const imported = await s.call("POST", "/v1/property/leads/import", { version: "leads-v1", leads: LEADS, complete: true }, { as: "owner" });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  const desk = async (o = { as: who }) => (await s.call("GET", "/v1/property/desk", undefined, o));
  const grade = (id, body, o = { as: who }) => s.call("POST", `/v1/property/houses/${id}/grade`, body, o);
  const house = async (id) => (await s.call("GET", `/v1/property/houses/${id}`, undefined, { as: who })).body;
  return { client, s, who, desk, grade, house };
}

test("a lead may carry the desk's evidence, and a lead that carries something else is refused", async () => {
  const r = await room();
  const list = (await r.desk()).body;
  const first = list.houses[0];
  assert.deepEqual([first.lead.profit_levels, first.lead.seen_level, first.lead.street, first.lead.street_sales], [EVIDENCE.profit_levels, EVIDENCE.seen_level, EVIDENCE.street, EVIDENCE.street_sales]);
  const send = (lead) => r.s.call("POST", "/v1/property/leads/import", { version: "leads-v2", leads: [lead] }, { as: "owner" });
  for (const [bad, why] of [
    [{ street_sales: [{ d: "March 2025", n: "12", p: 1 }] }, /2026-12/], [{ street_sales: [{ d: "2025-03", n: "12", p: 1, buyer: "A Fixture Name" }] }, /buyer/],
    [{ profit_levels: [{ ...EVIDENCE.profit_levels[0], note: "x" }] }, /note/], [{ profit_levels: [] }, /profit_levels/], [{ seen_level: "" }, /seen_level/],
  ]) {
    const refused = await send(fixtureLead(20, { market: "on", ...bad }));
    assert.equal(refused.status, 422, JSON.stringify(bad).slice(0, 80));
    assert.match(refused.body.reason, why);
  }
  // A house that is not for sale has no such evidence.
  assert.equal((await send(fixtureLead(21, { street: "Fixture Row" }))).status, 422);
});

test("the desk's list: houses for sale rated 3 or more for profit, best first, and any the person graded or marked as interested", async () => {
  const r = await room();
  const first = (await r.desk()).body;
  assert.deepEqual([first.total, first.shown, first.houses.map((h) => h.lead.profit_rating)], [3, 3, [4, 3, 3]]);
  assert.ok(first.houses.every((h) => h.lead.market === "on" && h.decision === null && h.grade === null && h.hasNote === false && /^[0-9a-f-]{36}$/.test(h.id)));
  assert.equal((await r.desk({ as: "owner" })).status, 200, "the owner of the house reads it too");
  assert.equal((await r.desk({ as: null })).status, 401);

  const all = (await r.s.call("GET", "/v1/property/leads?market=on&per=200")).body.leads;
  const [two, other, one] = [all[3], all[4], all[5]];
  assert.deepEqual([two.profitRating, one.profitRating], [2, 1]);
  assert.equal((await r.grade(two.id, { level: "heavy" })).status, 200);
  assert.equal((await r.s.call("POST", `/v1/property/houses/${one.id}/decision`, { decision: "interested" })).status, 200);
  assert.equal((await r.s.call("POST", `/v1/property/houses/${first.houses[1].id}/decision`, { decision: "pass", reason: "Fixture: a flying freehold." })).status, 200);
  assert.equal((await r.s.call("POST", `/v1/property/houses/${first.houses[0].id}/note`, { note: "Fixture note." })).status, 200);
  const after = (await r.desk()).body;
  assert.equal(after.total, 5);
  const by = new Map(after.houses.map((h) => [h.id, h]));
  assert.deepEqual([by.get(two.id).grade, by.get(one.id).decision, by.has(other.id)], ["heavy", "interested", false]);
  assert.deepEqual([by.get(first.houses[1].id).decision, by.get(first.houses[1].id).passReason, by.get(first.houses[0].hasNote ? "" : first.houses[0].id).hasNote], ["pass", "Fixture: a flying freehold.", true]);
  // Not for sale: never on the desk, whatever its rating.
  assert.ok(after.houses.every((h) => h.lead.market === "on"));
});

test("a grade: light, full or heavy, one a house, changed in place and taken back; the client's own call", async () => {
  const r = await room();
  const other = await room();
  const id = (await r.desk()).body.houses[0].id;
  assert.equal((await r.house(id)).grade, null);
  const saved = await r.grade(id, { level: "full" });
  assert.deepEqual([saved.status, saved.body], [200, { grade: { level: "full", at: "2026-12-02T10:00:00.000Z" } }]);
  assert.equal((await r.grade(id, { level: "light" })).status, 200);
  assert.equal((await r.house(id)).grade.level, "light");
  assert.deepEqual(await db.rows("select count(*)::int as n, max(graded_by::text) as by from property_grades where tenant_id = $1", [r.client.tenantId]), [{ n: 1, by: r.client.clientId }]);
  for (const bad of [{}, { level: "medium" }, { level: 2 }, { level: "full", note: "x" }, [], null]) assert.equal((await r.grade(id, bad)).status, 422, JSON.stringify(bad));
  assert.equal((await r.grade(id, { level: "heavy" }, { as: "owner" })).status, 403, "on a client's tenant the owner does not grade for the client");
  assert.deepEqual([(await r.grade(id, { level: "full" }, { as: null })).status, (await other.grade(id, { level: "full" })).status, (await r.grade("not-an-id", { level: "full" })).status], [401, 404, 404]);
  assert.deepEqual([(await r.grade(id, { level: "none" })).body, (await r.house(id)).grade], [{ grade: null }, null]);
  assert.deepEqual(await db.rows("select count(*)::int as n from property_grades where tenant_id = $1", [r.client.tenantId]), [{ n: 0 }]);
  const events = await db.rows("select reason_code, summary, payload from events where tenant_id = $1 and reason_code like 'grade%' order by created_at", [r.client.tenantId]);
  assert.deepEqual(events.map((e) => e.reason_code), ["grade_saved", "grade_saved", "grade_taken_back"]);
  assert.ok(!JSON.stringify(events).includes("Fixture"), "no address is in an event");
});

test("the owner's own desk: no client is made, and the owner is the one who decides, grades and may approve", async () => {
  const r = await room({ desk: true, clientName: undefined, clientEmail: undefined });
  assert.deepEqual(await db.rows("select role, may_approve from members where tenant_id = $1", [r.client.tenantId]), [{ role: "owner", may_approve: true }]);
  const id = (await r.desk()).body.houses[0].id;
  assert.equal((await r.grade(id, { level: "full" })).status, 200);
  assert.equal((await r.s.call("POST", `/v1/property/houses/${id}/decision`, { decision: "interested" }, { as: "owner" })).status, 200);
  assert.equal((await r.s.call("POST", `/v1/property/houses/${id}/note`, { note: "Fixture note." }, { as: "owner" })).status, 200);
  const one = (await r.desk()).body.houses.find((h) => h.id === id);
  assert.deepEqual([one.decision, one.grade, one.hasNote], ["interested", "full", true]);
  // It is still loaded by the owner, and still a client's kind of service to everything else.
  assert.equal((await r.s.call("POST", "/v1/property/leads/import", { version: "leads-v3", leads: [LEADS[0]] }, { as: "owner" })).status, 200);
  await assert.rejects(db.newClient({ desk: true }), /has no client/, "a desk is never given a client");
});

test("the desk's environment: no client's name or email, and only on a client's kind of service", () => {
  const good = { WH_TENANT_PROFILE: "property-client", WH_PROPERTY_DESK: "1", WH_TENANT_SLUG: "desk", WH_TENANT_NAME: "Fixture Desk", WH_REQUIRE_MEMBER: "1" };
  assert.deepEqual(clientProfileProblems(good), []);
  assert.equal(deskFromEnv(good), true);
  assert.ok(clientProfileProblems({ ...good, WH_CLIENT_EMAIL: "client@fixture-client.example.test" }).some((p) => p.includes("WH_CLIENT_EMAIL")));
  assert.ok(clientProfileProblems({ ...good, WH_PROPERTY_DESK: "yes" }).some((p) => p.includes("WH_PROPERTY_DESK")));
  assert.ok(clientProfileProblems({ ...good, ANTHROPIC_API_KEY_SALEKH: "fixture-value" }).length > 0, "a desk holds nothing of the house's either");
  assert.equal(deskFromEnv({ WH_TENANT_PROFILE: "property-client" }), false);
  assert.throws(() => deskFromEnv({ WH_PROPERTY_DESK: "1" }), /property-client service only/);
  assert.throws(() => deskFromEnv({ ...good, WH_PROPERTY_DESK: "true" }), /must be 1/);
});
