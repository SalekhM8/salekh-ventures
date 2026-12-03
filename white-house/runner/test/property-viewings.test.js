// Viewings: a record of each viewing of a house. "Viewings booked" is the number the Property room is measured by.
// A record only: nothing is sent, so there is no approval, and it is the same in dry run and live.
// Every name, address and figure here is a TEST FIXTURE. No house, agent or person here is real.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { makeClock } from "./helpers.js";
import { openClientDb, stubMailbox } from "./property-helpers.js";
import { parseInstant, viewingTimeProblem } from "../dist/property/viewings.js";

const db = openClientDb("viewings");
before(() => db.setup());
after(() => db.close());

const DAY = 24 * 60 * 60 * 1000;
const NOW = "2026-12-02T10:00:00.000Z"; // a Wednesday: the harness's own clock
const record = (s, house, body, opts) => s.call("POST", `/v1/property/houses/${house.id}/viewings`, body, opts);
const change = (s, viewing, body, opts) => s.call("POST", `/v1/property/viewings/${viewing.id}`, body, opts);
const stored = (client) => db.rows("select property_id, viewing_at, how, status, recorded_by, created_at, closed_by, closed_at from property_viewings where tenant_id = $1 order by created_at, viewing_at", [client.tenantId]);
const events = (client) => db.rows("select reason_code, summary, payload from events where tenant_id = $1 and reason_code like 'viewing_%' order by seq", [client.tenantId]);

test("a moment in time says its own time zone and really exists; the limits are 30 days back and 12 months ahead, to the minute", () => {
  assert.equal(parseInstant("2026-12-05T10:30:00Z").toISOString(), "2026-12-05T10:30:00.000Z");
  assert.equal(parseInstant("2026-12-05T10:30Z").toISOString(), "2026-12-05T10:30:00.000Z");
  assert.equal(parseInstant("2026-07-05T10:30:00+01:00").toISOString(), "2026-07-05T09:30:00.000Z", "summer time in London, said by the text itself");
  assert.equal(parseInstant("2026-12-05T10:30:45.123Z").toISOString(), "2026-12-05T10:30:00.000Z", "kept to the minute");
  assert.equal(parseInstant("2028-02-29T09:00:00Z").toISOString(), "2028-02-29T09:00:00.000Z", "a leap day is a day");
  for (const bad of ["2026-12-05T10:30:00", "2026-12-05 10:30:00Z", "2026-12-05", "2026-02-31T10:00:00Z", "2027-02-29T10:00:00Z", "2026-13-01T10:00:00Z", "2026-12-05T25:00:00Z", "2026-12-05T10:61:00Z",
    "2026-12-05T10:30:00+99:99", "5 December 2026 10:30", "tomorrow", "", 1796466600000, null, undefined, {}, ["2026-12-05T10:30:00Z"]]) {
    assert.equal(parseInstant(bad), null, JSON.stringify(bad));
  }
  const now = new Date(NOW);
  const at = (iso) => viewingTimeProblem(new Date(iso), now);
  assert.equal(at("2026-11-02T10:00:00Z"), null, "30 days ago to the minute");
  assert.match(at("2026-11-02T09:59:00Z"), /more than 30 days/);
  assert.equal(at("2027-12-02T10:00:00Z"), null, "12 months ahead to the minute");
  assert.match(at("2027-12-02T10:01:00Z"), /more than 12 months ahead/);
  assert.equal(at(NOW), null);
});

test("recording a viewing: when and how, in the name of whoever typed it; the room carries it; the event says nothing about the house", async () => {
  const client = await db.newClient();
  const s = await db.serve(client);
  const { on, off } = await db.withHouses(s);
  assert.deepEqual((await s.call("GET", "/v1/property/houses")).body.houses.map((x) => x.viewings), Array(18).fill([]), "a house with no viewing has an empty list");

  const first = await record(s, on[0], { at: "2026-12-05T10:30:00Z", how: "agent" });
  assert.equal(first.status, 200);
  const { id, recordedAt, ...rest } = first.body.viewing;
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual([recordedAt, rest], [NOW, { propertyId: on[0].id, at: "2026-12-05T10:30:00.000Z", how: "agent", status: "booked", closedAt: null }]);
  s.clock.advance(60_000);
  // An open viewing earlier the same day, and one the owner of a house that is not on the market agreed to, typed in by the owner of the house (the operator).
  assert.equal((await record(s, on[0], { at: "2026-12-05T09:00:00+00:00", how: "open" })).status, 200);
  const byOwner = await record(s, off[0], { at: "2026-12-12T14:00:00Z", how: "owner" }, { as: "owner" });
  assert.equal(byOwner.status, 200);

  assert.deepEqual((await stored(client)).map((r) => [r.property_id, r.viewing_at.toISOString(), r.how, r.status, r.recorded_by, r.closed_by, r.closed_at]), [
    [on[0].id, "2026-12-05T10:30:00.000Z", "agent", "booked", client.clientId, null, null],
    [on[0].id, "2026-12-05T09:00:00.000Z", "open", "booked", client.clientId, null, null],
    [off[0].id, "2026-12-12T14:00:00.000Z", "owner", "booked", client.ownerId, null, null],
  ]);

  // The room's payload carries them: on each house in the list, and on the house's own sheet, in the order they happen.
  const list = (await s.call("GET", "/v1/property/houses")).body.houses;
  const of = (house) => list.find((x) => x.id === house.id).viewings;
  assert.deepEqual(of(on[0]).map((v) => [v.at, v.how, v.status]), [["2026-12-05T09:00:00.000Z", "open", "booked"], ["2026-12-05T10:30:00.000Z", "agent", "booked"]]);
  assert.deepEqual(of(off[0]).map((v) => [v.at, v.how, v.status]), [["2026-12-12T14:00:00.000Z", "owner", "booked"]]);
  assert.equal(list.filter((x) => x.viewings.length > 0).length, 2);
  const one = (await s.call("GET", `/v1/property/houses/${on[0].id}`)).body;
  assert.deepEqual(one.house.viewings, of(on[0]));
  assert.deepEqual(one.house.viewings[1], first.body.viewing);
  // The owner reads the same.
  assert.deepEqual((await s.call("GET", `/v1/property/houses/${on[0].id}`, undefined, { as: "owner" })).body.house.viewings, of(on[0]));

  // The same house at the same minute is one viewing, however it is typed. Another house at that time is its own.
  const again = await record(s, on[0], { at: "2026-12-05T11:30:30+01:00", how: "open" });
  assert.deepEqual([again.status, again.body], [409, { reason: "already_recorded" }]);
  assert.equal((await record(s, on[1], { at: "2026-12-05T10:30:00Z", how: "agent" })).status, 200);
  assert.equal((await stored(client)).length, 4);

  // A fixed line and no payload: never which house, when or how.
  assert.deepEqual((await events(client)).map((e) => [e.reason_code, e.summary, e.payload]), Array(4).fill(["viewing_booked", "A viewing was recorded for a house", null]));
  assert.ok(!/Fixture \w+ Row|ZZ\d \dZZ|2026-12-05|2026-12-12/.test(JSON.stringify((await s.call("GET", "/v1/house", undefined, { as: "owner" })).body)), "nothing of it is in the house snapshot");
  // Nothing was put to anyone for a yes, and no action was taken: it is a record.
  assert.deepEqual(await db.rows("select (select count(*)::int from approvals where tenant_id = $1) as approvals, (select count(*)::int from actions where tenant_id = $1) as actions, (select count(*)::int from proposals where tenant_id = $1) as proposals", [client.tenantId]), [{ approvals: 0, actions: 0, proposals: 0 }]);
});

test("what is refused: a time that is not one or is out of range, a how that is not one of three, anything else in the body, a house that is not there, and someone who may not", async () => {
  const client = await db.newClient();
  const s = await db.serve(client);
  const { on } = await db.withHouses(s);
  const house = on[0];
  const good = { at: "2026-12-05T10:30:00Z", how: "agent" };

  for (const at of ["2026-12-05T10:30:00", "2026-02-31T10:00:00Z", "next Saturday", "", null, undefined, 1796466600000]) {
    const r = await record(s, house, { ...good, at });
    assert.equal(r.status, 422, JSON.stringify(at));
    assert.match(r.body.reason, /date and time with its time zone/);
  }
  // The limits, against the runner's own clock: 30 days back and 12 months ahead are allowed, a minute further is not.
  assert.match((await record(s, house, { ...good, at: "2026-11-02T09:59:00Z" })).body.reason, /more than 30 days/);
  assert.match((await record(s, house, { ...good, at: "2027-12-02T10:01:00Z" })).body.reason, /more than 12 months ahead/);
  assert.equal((await record(s, house, { ...good, at: "2025-12-05T10:30:00Z" })).status, 422);
  assert.equal((await record(s, house, { ...good, at: "2036-12-05T10:30:00Z" })).status, 422);
  assert.equal((await stored(client)).length, 0);
  assert.equal((await record(s, house, { ...good, at: "2026-11-02T10:00:00Z" })).status, 200, "30 days ago: a viewing that has already happened can be written down");
  assert.equal((await record(s, house, { ...good, at: "2027-12-02T10:00:00Z" })).status, 200, "12 months ahead");

  for (const how of ["phone", "Agent", "", null, undefined, 1, ["agent"]]) {
    const r = await record(s, house, { ...good, at: "2026-12-06T10:30:00Z", how });
    assert.deepEqual([r.status, r.body.reason], [422, "how must be agent, open or owner"], JSON.stringify(how));
  }
  // There is nowhere to put a name, a telephone number, an email address or a note, and a request that carries one is refused whole.
  for (const extra of [{ note: "fixture note" }, { ownerName: "A. Fixture-Owner" }, { phone: "07000 000000" }, { email: "owner@fixture-owner.example.test" }, { status: "done" }, { recordedBy: client.ownerId }]) {
    const r = await record(s, house, { ...good, at: "2026-12-06T10:30:00Z", ...extra });
    assert.equal(r.status, 422, JSON.stringify(extra));
    assert.match(r.body.reason, /and nothing else/);
  }
  for (const body of [null, [], "2026-12-06T10:30:00Z", {}]) assert.equal((await record(s, house, body)).status, 422, JSON.stringify(body));
  const columns = (await db.rows("select column_name from information_schema.columns where table_schema = 'public' and table_name = 'property_viewings' order by ordinal_position")).map((c) => c.column_name);
  assert.deepEqual(columns, ["property_viewing_id", "tenant_id", "business_id", "property_id", "viewing_at", "how", "status", "recorded_by", "created_at", "closed_by", "closed_at"], "when, how, where it stands and who typed it: no text of any kind");

  for (const id of ["nonsense", randomUUID()]) assert.equal((await record(s, { id }, { ...good, at: "2026-12-06T10:30:00Z" })).status, 404, id);
  // Someone who only reads, someone who is not a member, and nobody at all.
  const viewerId = randomUUID();
  await db.rows("insert into members (member_id, tenant_id, display_name, role, may_approve, status) values ($1, $2, 'Fixture viewer', 'viewer', false, 'active')", [viewerId, client.tenantId]);
  const byViewer = await record(s, house, { ...good, at: "2026-12-06T10:30:00Z" }, { as: viewerId });
  assert.deepEqual([byViewer.status, byViewer.body], [403, { reason: "not_permitted" }]);
  assert.equal((await s.call("GET", `/v1/property/houses/${house.id}`, undefined, { as: viewerId })).body.house.viewings.length, 2, "a viewer reads them");
  assert.notEqual((await record(s, house, { ...good, at: "2026-12-06T10:30:00Z" }, { as: randomUUID() })).status, 200);
  assert.equal((await record(s, house, { ...good, at: "2026-12-06T10:30:00Z" }, { as: null })).status, 401);
  assert.equal((await record(s, house, { ...good, at: "2026-12-06T10:30:00Z" }, { token: "not-the-token" })).status, 401);
  assert.equal((await stored(client)).length, 2);
});

test("booked becomes done or cancelled, once: neither is ever changed afterwards", async () => {
  const client = await db.newClient();
  const s = await db.serve(client);
  const { on, off } = await db.withHouses(s);
  const book = async (house, at, how = "agent") => (await record(s, house, { at, how })).body.viewing;
  const a = await book(on[0], "2026-12-01T10:30:00Z");
  const b = await book(on[1], "2026-12-05T10:30:00Z");
  const c = await book(off[0], "2026-12-06T10:30:00Z", "owner");

  for (const body of [{ status: "booked" }, { status: "Done" }, { status: "" }, {}, null, { status: "done", note: "fixture note" }, { status: "done", at: "2026-12-09T10:30:00Z" }, { status: "cancelled", how: "open" }]) {
    assert.equal((await change(s, a, body)).status, 422, JSON.stringify(body));
  }
  for (const id of ["nonsense", randomUUID(), on[0].id]) assert.equal((await change(s, { id }, { status: "done" })).status, 404, id);
  assert.deepEqual((await stored(client)).map((r) => r.status), ["booked", "booked", "booked"]);

  s.clock.advance(60_000);
  const done = await change(s, a, { status: "done" });
  assert.deepEqual([done.status, done.body.viewing], [200, { ...a, status: "done", closedAt: "2026-12-02T10:01:00.000Z" }]);
  const cancelled = await change(s, b, { status: "cancelled" }, { as: "owner" });
  assert.deepEqual([cancelled.status, cancelled.body.viewing.status], [200, "cancelled"]);

  // Final, both of them, whoever asks and whatever they ask for.
  s.clock.advance(60_000);
  for (const as of ["client", "owner"]) {
    for (const status of ["done", "cancelled"]) {
      assert.deepEqual([(await change(s, a, { status }, { as })).status, (await change(s, a, { status }, { as })).body], [409, { reason: "already_done" }]);
      assert.deepEqual([(await change(s, b, { status }, { as })).status, (await change(s, b, { status }, { as })).body], [409, { reason: "already_cancelled" }]);
    }
  }
  assert.deepEqual((await stored(client)).map((r) => [r.status, r.closed_by, r.closed_at?.toISOString() ?? null]), [
    ["done", client.clientId, "2026-12-02T10:01:00.000Z"], ["cancelled", client.ownerId, "2026-12-02T10:01:00.000Z"], ["booked", null, null],
  ]);
  // A viewer changes nothing.
  const viewerId = randomUUID();
  await db.rows("insert into members (member_id, tenant_id, display_name, role, may_approve, status) values ($1, $2, 'Fixture viewer', 'viewer', false, 'active')", [viewerId, client.tenantId]);
  assert.deepEqual((await change(s, c, { status: "cancelled" }, { as: viewerId })).body, { reason: "not_permitted" });
  assert.equal((await change(s, c, { status: "cancelled" }, { as: null })).status, 401);

  // A cancelled viewing leaves its time free: the same house at the same time can be booked again.
  assert.equal((await record(s, on[1], { at: "2026-12-05T10:30:00Z", how: "open" })).status, 200);
  const sheet = (await s.call("GET", `/v1/property/houses/${on[1].id}`)).body.house.viewings;
  assert.deepEqual(sheet.map((v) => [v.how, v.status]).sort(), [["agent", "cancelled"], ["open", "booked"]]);

  assert.deepEqual((await events(client)).map((e) => [e.reason_code, e.summary, e.payload]), [
    ...Array(3).fill(["viewing_booked", "A viewing was recorded for a house", null]),
    ["viewing_done", "A viewing was marked as done", null], ["viewing_cancelled", "A viewing was cancelled", null],
    ["viewing_booked", "A viewing was recorded for a house", null],
  ]);
  // The database itself: nobody deletes one, when and how are never rewritten, and the UI's role writes none of it.
  const denied = (pool, sql) => assert.rejects(pool.tx(client.tenantId, (t) => t.query(sql)), /permission denied/, sql);
  for (const pool of [client.gatewayDb, client.uiDb, client.agentDb]) await denied(pool, "delete from property_viewings");
  await denied(client.gatewayDb, "update property_viewings set viewing_at = now()");
  await denied(client.gatewayDb, "update property_viewings set how = 'open'");
  await denied(client.gatewayDb, "update property_viewings set property_id = property_id");
  await denied(client.uiDb, "update property_viewings set status = 'done'");
  await denied(client.agentDb, "select * from property_viewings");
  await assert.rejects(client.gatewayDb.tx(client.tenantId, (t) => t.query("update property_viewings set status = 'done' where status = 'booked'")), /check constraint/, "done without who and when");
});

test("a house the client passed on gets no new viewing; one already booked stays until a person cancels it; interested again, and it can", async () => {
  const client = await db.newClient();
  const s = await db.serve(client);
  const { on } = await db.withHouses(s);
  const house = on[0];
  const booked = (await record(s, house, { at: "2026-12-05T10:30:00Z", how: "agent" })).body.viewing;
  s.clock.advance(1000);
  assert.equal((await s.call("POST", `/v1/property/houses/${house.id}/decision`, { decision: "pass", reason: "Fixture reason: the street floods" })).status, 200);
  for (const as of ["client", "owner"]) {
    const refused = await record(s, house, { at: "2026-12-06T10:30:00Z", how: "open" }, { as });
    assert.deepEqual([refused.status, refused.body], [409, { reason: "house_passed" }]);
  }
  assert.deepEqual((await s.call("GET", `/v1/property/houses/${house.id}`)).body.house.viewings.map((v) => v.status), ["booked"], "the pass did not touch what was booked");
  assert.equal((await change(s, booked, { status: "cancelled" })).status, 200, "and it can still be cancelled");
  // Another house is not affected, and a change of mind opens this one again.
  assert.equal((await record(s, on[1], { at: "2026-12-06T10:30:00Z", how: "open" })).status, 200);
  s.clock.advance(1000);
  await s.call("POST", `/v1/property/houses/${house.id}/decision`, { decision: "interested" });
  assert.equal((await record(s, house, { at: "2026-12-06T10:30:00Z", how: "open" })).status, 200);
});

test("another client's viewings are simply not there: not seen, not recorded against, not changed", async () => {
  const mine = await db.newClient();
  const theirs = await db.newClient();
  const s = await db.serve(mine);
  const o = await db.serve(theirs);
  const myHouse = (await db.withHouses(s)).on[0];
  const theirHouse = (await db.withHouses(o)).on[0];
  const theirViewing = (await record(o, theirHouse, { at: "2026-12-05T10:30:00Z", how: "agent" })).body.viewing;

  // Through the API, as this client and as the owner on this client's tenant.
  for (const as of ["client", "owner"]) {
    assert.equal((await record(s, theirHouse, { at: "2026-12-06T10:30:00Z", how: "agent" }, { as })).status, 404);
    assert.equal((await change(s, theirViewing, { status: "cancelled" }, { as })).status, 404);
    assert.equal((await s.call("GET", `/v1/property/houses/${theirHouse.id}`, undefined, { as })).status, 404);
  }
  // The other client's member is nobody here.
  assert.notEqual((await record(s, myHouse, { at: "2026-12-06T10:30:00Z", how: "agent" }, { as: theirs.clientId })).status, 200);
  assert.ok((await s.call("GET", "/v1/property/houses")).body.houses.every((x) => x.viewings.length === 0));
  assert.deepEqual((await o.call("GET", `/v1/property/houses/${theirHouse.id}`)).body.house.viewings.map((v) => v.status), ["booked"], "theirs is as it was");

  // At the database, under each of the three logins: one tenant's rows cannot be read, changed or added to from another's.
  for (const pool of [mine.gatewayDb, mine.uiDb]) {
    assert.equal((await pool.tx(mine.tenantId, (t) => t.query("select count(*)::int as n from property_viewings"))).rows[0].n, 0);
    assert.equal((await pool.tx(theirs.tenantId, (t) => t.query("select count(*)::int as n from property_viewings"))).rows[0].n, 1);
  }
  const touched = await mine.gatewayDb.tx(mine.tenantId, (t) => t.query("update property_viewings set status = 'cancelled', closed_by = $1, closed_at = now()", [mine.clientId]));
  assert.equal(touched.rowCount, 0);
  await assert.rejects(
    mine.gatewayDb.tx(mine.tenantId, (t) => t.query(
      "insert into property_viewings (tenant_id, business_id, property_id, viewing_at, how, recorded_by) values ($1, $2, $3, now(), 'agent', $4)", [theirs.tenantId, theirs.businessId, theirHouse.id, theirs.clientId])),
    /row-level security/);
  // A viewing cannot be hung on another tenant's house, or signed with another tenant's member.
  await assert.rejects(
    mine.gatewayDb.tx(mine.tenantId, (t) => t.query(
      "insert into property_viewings (tenant_id, business_id, property_id, viewing_at, how, recorded_by) values ($1, $2, $3, now(), 'agent', $4)", [mine.tenantId, mine.businessId, theirHouse.id, mine.clientId])),
    /foreign key/);
  await assert.rejects(
    mine.gatewayDb.tx(mine.tenantId, (t) => t.query(
      "insert into property_viewings (tenant_id, business_id, property_id, viewing_at, how, recorded_by) values ($1, $2, $3, now(), 'agent', $4)", [mine.tenantId, mine.businessId, myHouse.id, theirs.clientId])),
    /foreign key/);
  assert.deepEqual((await stored(theirs)).map((r) => r.status), ["booked"]);
});

test("the same in dry run and live: nothing is sent, nothing waits for a yes, and the mailbox is never touched", async () => {
  const results = [];
  for (const mode of ["dry_run", "live"]) {
    const client = await db.newClient();
    const mailbox = stubMailbox({ untouchable: true });
    const s = await db.serve(client, { mode, mailbox });
    const { on, off } = await db.withHouses(s);
    assert.equal((await s.call("GET", "/v1/property/houses")).body.mode, mode);
    const a = await record(s, on[0], { at: "2026-12-05T10:30:00Z", how: "agent" });
    const b = await record(s, off[0], { at: "2026-12-06T10:30:00Z", how: "owner" });
    const done = await change(s, a.body.viewing, { status: "done" });
    const cancelled = await change(s, b.body.viewing, { status: "cancelled" });
    // With everything stopped as well: a record is not an action, so the kill switch has nothing to stop.
    await s.call("POST", "/v1/kill-switch", { on: true }, { as: "owner" });
    const stopped = await record(s, on[1], { at: "2026-12-07T10:30:00Z", how: "open" });
    assert.deepEqual(mailbox.touched, [], mode);
    assert.deepEqual(await db.rows("select (select count(*)::int from approvals where tenant_id = $1) as approvals, (select count(*)::int from actions where tenant_id = $1) as actions, (select count(*)::int from property_messages where tenant_id = $1) as emails, (select count(*)::int from property_letters where tenant_id = $1) as letters", [client.tenantId]),
      [{ approvals: 0, actions: 0, emails: 0, letters: 0 }], mode);
    const strip = ({ id: _i, propertyId: _p, ...rest }) => rest;
    results.push({
      answers: [a, b, done, cancelled, stopped].map((r) => [r.status, strip(r.body.viewing)]),
      rows: (await stored(client)).map((r) => [r.viewing_at.toISOString(), r.how, r.status]),
      events: (await events(client)).map((e) => [e.reason_code, e.summary, e.payload]),
    });
  }
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[0].rows, [["2026-12-05T10:30:00.000Z", "agent", "done"], ["2026-12-06T10:30:00.000Z", "owner", "cancelled"], ["2026-12-07T10:30:00.000Z", "open", "booked"]]);
});

test("the weekly summary counts them: booked this week, in the last 30 days and in total, done, and what is coming up", async () => {
  const client = await db.newClient();
  const clock = makeClock(new Date("2026-10-20T09:00:00Z"));
  const s = await db.serve(client, { clock });
  const { on, off } = await db.withHouses(s);
  const at = (iso) => clock.advance(new Date(iso).getTime() - clock.now().getTime());
  const book = async (house, when, how) => {
    const r = await record(s, house, { at: when, how });
    assert.equal(r.status, 200, when);
    return r.body.viewing;
  };
  const summary = async () => {
    assert.equal((await s.call("POST", `/v1/rooms/${client.room}/run`, {}, { as: "owner" })).status, 202);
    await s.runtime.idle();
    const [latest] = (await s.call("GET", "/v1/property/summaries")).body.summaries;
    const body = (await s.call("GET", `/v1/outputs/${latest.id}`)).body.body;
    return body.slice(body.indexOf("## Viewings"), body.indexOf("## Houses"));
  };

  // Before any: every figure is nought, and the section is there.
  assert.equal(await summary(), ["## Viewings", "", "- Booked this week: 0", "- Booked in the last 30 days: 0", "- Booked in total: 0", "- Done so far: 0", "- Coming up: 0", "", ""].join("\n"));

  // Six weeks before the summary: one that took place, and one that was cancelled.
  const old = await book(on[0], "2026-10-24T10:00:00Z", "agent");
  const dropped = await book(on[1], "2026-10-25T10:00:00Z", "agent");
  at("2026-10-26T09:00:00Z");
  await change(s, old, { status: "done" });
  await change(s, dropped, { status: "cancelled" });
  // Three weeks before: one more, done.
  at("2026-11-13T09:00:00Z");
  const middle = await book(on[2], "2026-11-14T10:00:00Z", "open");
  at("2026-11-16T09:00:00Z");
  await change(s, middle, { status: "done" });
  // In the week itself: three booked (one in summer-time's other half of the year, one typed in after it happened), and one booked then cancelled.
  at("2026-11-30T09:00:00Z");
  await book(on[0], "2026-12-05T10:30:00Z", "agent");
  await book(off[0], "2027-07-03T13:00:00Z", "owner"); // 14:00 in London
  await book(on[3], "2026-11-28T15:00:00Z", "open"); // last Saturday: it has been, and nobody has marked it done yet
  const changedMind = await book(on[4], "2026-12-08T10:00:00Z", "agent");
  await change(s, changedMind, { status: "cancelled" });

  at("2026-12-04T08:00:00Z"); // Friday
  assert.equal(await summary(), [
    "## Viewings",
    "",
    "- Booked this week: 3",
    "- Booked in the last 30 days: 4",
    "- Booked in total: 5",
    "- Done so far: 2",
    "- Coming up: 2",
    "  - 1 Fixture Alder Row, ZZ1 1ZZ, Saturday 5 December at 10:30",
    `  - ${off[0].address}, ${off[0].postcode}, Saturday 3 July at 14:00`,
    "",
    "",
  ].join("\n"));

  // A week on with nothing new: the week is quiet, the totals stand, and a viewing that has been and gone is no longer coming up.
  at("2026-12-11T08:00:00Z");
  assert.equal(await summary(), [
    "## Viewings",
    "",
    "- Booked this week: 0",
    "- Booked in the last 30 days: 4",
    "- Booked in total: 5",
    "- Done so far: 2",
    "- Coming up: 1",
    `  - ${off[0].address}, ${off[0].postcode}, Saturday 3 July at 14:00`,
    "",
    "",
  ].join("\n"));

  // More than ten to come: the count is of all of them, the first ten are named, and the rest are counted.
  at("2026-12-11T09:00:00Z");
  for (let i = 0; i < 11; i += 1) await book(on[5], `2026-12-${String(14 + i).padStart(2, "0")}T10:00:00Z`, "agent");
  at("2026-12-11T09:05:00Z");
  const many = await summary();
  assert.match(many, /- Booked this week: 11\n- Booked in the last 30 days: 15\n- Booked in total: 16\n- Done so far: 2\n- Coming up: 12\n/);
  assert.equal(many.split("\n").filter((line) => line.startsWith("  - ")).length, 11);
  assert.match(many, /Wednesday 23 December at 10:00\n {2}- and 2 more\n/);
  // Nothing about who: the summary names a house and a time and that is all.
  assert.ok(!/agent|owner|open/i.test(many.replace(/Booked|Coming up/g, "")));
});
