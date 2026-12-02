// The Property room: importing the list, reading the houses back, and the client's Interested or Pass.
// The list is a copy of a real one with every address made up. No house, street or person here is real.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { openHarness } from "./helpers.js";
import { makeHouse } from "./house-helpers.js";
import { FIXTURE_LIST, openClientDb } from "./property-helpers.js";
import { parseList } from "../dist/property/import.js";
import { addressKey } from "../dist/property/common.js";

const db = openClientDb("room");
const h = openHarness();
const open = [];
before(() => db.setup());
after(async () => {
  await Promise.all(open.map((x) => x.close()));
  await db.close();
  await h.close();
});

const clone = (v) => JSON.parse(JSON.stringify(v));
const IMPORT = "/v1/property/import?version=fixture-v1";

test("the list's own shape: price_kind is exactly one of two values, and one bad house refuses the whole list", () => {
  const ok = parseList(FIXTURE_LIST, "fixture-v1");
  assert.equal(ok.ok, true);
  assert.deepEqual([ok.houses.length, ok.houses.filter((x) => x.market === "on").length, ok.houses.filter((x) => x.market === "off").length], [18, 8, 10]);
  assert.deepEqual([ok.houses[0].address, ok.houses[0].postcode, ok.houses[0].key], ["1 Fixture Alder Row", "ZZ1 1ZZ", "1 fixture alder row zz11zz"]);
  assert.equal(addressKey("1,  Fixture   ALDER Row.", "zz1 1zz"), "1 fixture alder row zz11zz", "one key however the address is typed");
  const bad = (change, pattern, version = "fixture-v1") => {
    const list = clone(FIXTURE_LIST);
    change(list);
    const r = parseList(list, version);
    assert.equal(r.ok, false);
    assert.match(r.reason, pattern);
  };
  for (const kind of ["estimate", "Asking", "asking ", "its value today.", "", null, undefined]) bad((l) => { l[4].price_kind = kind; }, /house 5: price_kind must be exactly "asking" or "its value today"/);
  bad((l) => { l[2].owner_phone = "07000 000000"; }, /house 3: .*owner_phone/); // nothing unexpected is carried in
  bad((l) => { l[1].a = l[0].a.toUpperCase(); }, /house 2: the same address is in the list twice/);
  bad((l) => { l[0].a = "1 Fixture Alder Row"; }, /house 1: the address must end with a comma and a postcode/);
  bad((l) => { l[9].url = "https://listings.example.test/house/10"; }, /house 10: a house that is not on the market cannot have a listing link or an estate agent/);
  bad((l) => { l[9].agent_email = "agent@fixture-agents.example.test"; l[9].agent_name = "Fixture Agents"; }, /house 10: a house that is not on the market/);
  bad((l) => { l[0].agent_email = "agent@fixture-agents.example.test"; }, /house 1: give the agent's name and email together/);
  bad((l) => { l[0].url = "http://listings.example.test/house/1"; }, /house 1: url/);
  bad((l) => { l[0].price = 180000.5; }, /house 1: the price must be a whole number of pounds/);
  bad((l) => { delete l[0].plays[0].numbers.works; }, /house 1: plays\.0\.numbers\.works/);
  bad(() => undefined, /version/, "");
  bad(() => undefined, /version/, "../etc");
  assert.equal(parseList({ houses: FIXTURE_LIST }, "fixture-v1").ok, false);
  assert.equal(parseList([], "fixture-v1").ok, false);
});

test("import: 18 houses, 8 on the market and 10 not; twice changes nothing; the owner's job only; a bad list stores nothing", async () => {
  const client = await db.newClient();
  const s = await db.serve(client);
  const byClient = await s.call("POST", IMPORT, FIXTURE_LIST);
  assert.deepEqual([byClient.status, byClient.body], [403, { reason: "not_permitted" }]);
  assert.equal((await db.rows("select count(*)::int as n from properties where tenant_id = $1", [client.tenantId]))[0].n, 0);

  const first = await s.call("POST", IMPORT, FIXTURE_LIST, { as: "owner" });
  assert.deepEqual([first.status, first.body], [200, { imported: { total: 18, added: 18, changed: 0, unchanged: 0, onMarket: 8, offMarket: 10 } }]);
  const stored = () => db.rows("select market, count(*)::int as n, max(updated_at) as at from properties where tenant_id = $1 group by market order by market", [client.tenantId]);
  const before = await stored();
  assert.deepEqual(before.map((r) => [r.market, r.n]), [["off", 10], ["on", 8]]);
  s.clock.advance(60_000);
  const second = await s.call("POST", IMPORT, FIXTURE_LIST, { as: "owner" });
  assert.deepEqual(second.body, { imported: { total: 18, added: 0, changed: 0, unchanged: 18, onMarket: 8, offMarket: 10 } });
  assert.deepEqual(await stored(), before, "not one row was touched");

  // The body may be the list itself with ?version=, or { version, houses }.
  const wrapped = await s.call("POST", "/v1/property/import", { version: "fixture-v1", houses: FIXTURE_LIST }, { as: "owner" });
  assert.equal(wrapped.body.imported.unchanged, 18);
  assert.equal((await s.call("POST", "/v1/property/import", FIXTURE_LIST, { as: "owner" })).status, 422, "no version, no import");

  // One wrong price_kind anywhere: nothing of the list is stored.
  const other = await db.newClient();
  const o = await db.serve(other);
  const list = clone(FIXTURE_LIST);
  list[17].price_kind = "estimate";
  const refused = await o.call("POST", IMPORT, list, { as: "owner" });
  assert.equal(refused.status, 422);
  assert.match(refused.body.reason, /house 18: price_kind/);
  assert.equal((await db.rows("select count(*)::int as n from properties where tenant_id = $1", [other.tenantId]))[0].n, 0);

  // Nothing about a house is in an event or in the house snapshot: counts only.
  const events = JSON.stringify(await db.rows("select summary, payload from events where tenant_id = $1", [client.tenantId]));
  assert.ok(!/Fixture \w+ Row|ZZ\d \dZZ/.test(events));
  assert.match(events, /A list of 18 houses was imported/);
  assert.ok(!/Fixture \w+ Row|ZZ\d \dZZ/.test(JSON.stringify((await s.call("GET", "/v1/house")).body)));
});

test("import: a later list updates what changed and adds what is new; nothing is ever deleted; a typed agent is kept unless the file gives one", async () => {
  const client = await db.newClient();
  const s = await db.serve(client);
  const { on } = await db.withHouses(s);
  const typed = await s.call("POST", `/v1/property/houses/${on[0].id}/agent`, { name: "Fixture Agents", email: "sales@fixture-agents.example.test" }, { as: "owner" });
  assert.deepEqual([typed.status, typed.body.house.agent], [200, { name: "Fixture Agents", email: "sales@fixture-agents.example.test", source: "typed" }]);

  const next = clone(FIXTURE_LIST).slice(0, 17); // the last house has dropped off the list
  next[0].price = 175000; // its asking price came down
  next[0].plays[0].numbers.price = 175000;
  next[1].agent_name = "Fixture Lettings and Sales";
  next[1].agent_email = "office@fixture-lettings.example.test";
  next.push({ ...clone(FIXTURE_LIST[2]), a: "40 Fixture Vetch Row, ZZ4 4ZZ" });
  const done = await s.call("POST", "/v1/property/import?version=fixture-v2", next, { as: "owner" });
  assert.deepEqual(done.body, { imported: { total: 18, added: 1, changed: 2, unchanged: 15, onMarket: 9, offMarket: 9 } });
  const houses = (await s.call("GET", "/v1/property/houses")).body.houses;
  assert.equal(houses.length, 19, "the house that dropped off the list is still there");
  const byAddress = (a) => houses.find((x) => x.address === a);
  assert.deepEqual([byAddress("1 Fixture Alder Row").price, byAddress("1 Fixture Alder Row").listVersion, byAddress("1 Fixture Alder Row").agent.source], [175000, "fixture-v2", "typed"]);
  assert.deepEqual(byAddress("2 Fixture Bramble Row").agent, { name: "Fixture Lettings and Sales", email: "office@fixture-lettings.example.test", source: "import" });
  assert.equal(byAddress("18 Fixture Umber Row").listVersion, "fixture-v1");
  assert.equal(byAddress("40 Fixture Vetch Row").listVersion, "fixture-v2");
});

test("the import alone takes a large body; every other route keeps the small limit", async () => {
  const client = await db.newClient();
  const s = await db.serve(client);
  const big = [];
  for (let i = 0; i < 120; i += 1) big.push({ ...clone(FIXTURE_LIST[i % 18]), a: `${i + 1} Fixture Long Row, ZZ${(i % 9) + 1} ${(i % 9) + 1}ZZ` });
  assert.ok(JSON.stringify(big).length > 64 * 1024);
  const done = await s.call("POST", IMPORT, big, { as: "owner" });
  assert.deepEqual([done.status, done.body.imported.total], [200, 120]);
  const tooBig = await s.call("POST", "/v1/kill-switch", { on: false, padding: "x".repeat(70 * 1024) }, { as: "owner" });
  assert.equal(tooBig.status, 400);
  const huge = await s.call("POST", IMPORT, { version: "fixture-v1", houses: [], padding: "x".repeat(1100 * 1024) }, { as: "owner" });
  assert.equal(huge.status, 400, "and the import has a limit of its own");
});

test("reading the houses back: every figure equals the file's, to the pound", async () => {
  const client = await db.newClient();
  const s = await db.serve(client);
  await db.withHouses(s);
  const list = (await s.call("GET", "/v1/property/houses")).body;
  assert.deepEqual([list.mode, list.houses.length], ["dry_run", 18]);
  assert.deepEqual(list.mailbox, { connected: false, address: null });
  for (const row of FIXTURE_LIST) {
    const [address, postcode] = row.a.split(", ");
    const got = list.houses.find((x) => x.address === address);
    assert.ok(got, address);
    assert.deepEqual([got.postcode, got.price, got.priceKind, got.market, got.listingUrl], [postcode, row.price, row.price_kind, row.price_kind === "asking" ? "on" : "off", row.url]);
    // The sheet is the file's row, whole and unchanged: the profit, the break-even, the top price, the cost table.
    assert.deepEqual(got.sheet, row);
    for (const [i, play] of row.plays.entries()) {
      assert.deepEqual([got.sheet.plays[i].profit, got.sheet.plays[i].break_even, got.sheet.plays[i].max_price, got.sheet.plays[i].profit_at_max], [play.profit, play.break_even, play.max_price, play.profit_at_max]);
      assert.deepEqual(got.sheet.plays[i].numbers, play.numbers);
      // (The file's own all-in figure is shown as it is. In the list this was copied from, one house's is £1 away from
      // the sum of its parts, from rounding where the list is made: the runner shows the file's figure and does no sums.)
    }
    assert.deepEqual([got.decision, got.agent, got.open], [null, null, []]);
    const one = await s.call("GET", `/v1/property/houses/${got.id}`);
    assert.equal(one.status, 200);
    assert.deepEqual(one.body.house.sheet, row);
    assert.deepEqual([one.body.decisions, one.body.messages, one.body.letters], [[], [], []]);
  }
  // Tier first, then the list's own order.
  assert.deepEqual(list.houses.map((x) => x.sheet.tier), [...list.houses.map((x) => x.sheet.tier)].sort((a, b) => a - b));
  const order = FIXTURE_LIST.map((row, i) => ({ a: row.a, tier: row.tier, i })).sort((x, y) => x.tier - y.tier || x.i - y.i).map((x) => x.a);
  assert.deepEqual(list.houses.map((x) => `${x.address}, ${x.postcode}`), order);
  // An id that is not a house, and another client's house, are simply not found.
  const other = await db.newClient();
  const o = await db.serve(other);
  const theirs = (await db.withHouses(o)).houses[0];
  for (const id of ["nonsense", randomUUID(), theirs.id]) assert.equal((await s.call("GET", `/v1/property/houses/${id}`)).status, 404, id);
  assert.equal((await o.call("GET", "/v1/property/houses")).body.houses.length, 18);
});

test("Interested and Pass: a pass needs a reason, the client's own id is recorded, and the event says nothing about the house", async () => {
  const client = await db.newClient();
  const s = await db.serve(client);
  const { houses } = await db.withHouses(s);
  const [one, two] = houses;
  const decide = (house, body, opts) => s.call("POST", `/v1/property/houses/${house.id}/decision`, body, opts);

  const noReason = await decide(one, { decision: "pass" });
  assert.equal(noReason.status, 422);
  assert.match(noReason.body.reason, /reason/);
  assert.equal((await decide(one, { decision: "pass", reason: "   " })).status, 422);
  assert.equal((await decide(one, { decision: "maybe" })).status, 422);
  assert.equal((await decide(one, { decision: "pass", reason: "x".repeat(1001) })).status, 422);
  assert.equal((await decide({ id: randomUUID() }, { decision: "interested" })).status, 404);
  // The decision is the client's: the owner of a client's tenant cannot make it.
  const byOwner = await decide(one, { decision: "interested" }, { as: "owner" });
  assert.deepEqual([byOwner.status, byOwner.body], [403, { reason: "not_permitted" }]);
  assert.equal((await db.rows("select count(*)::int as n from property_decisions where tenant_id = $1", [client.tenantId]))[0].n, 0);

  const passed = await decide(one, { decision: "pass", reason: "Fixture reason: the street floods" });
  assert.deepEqual([passed.status, passed.body.decision.decision, passed.body.decision.reason], [200, "pass", "Fixture reason: the street floods"]);
  s.clock.advance(1000);
  assert.equal((await decide(two, { decision: "interested" })).status, 200);
  assert.deepEqual(
    await db.rows("select decision, reason, member_id from property_decisions where tenant_id = $1 order by created_at", [client.tenantId]),
    [{ decision: "pass", reason: "Fixture reason: the street floods", member_id: client.clientId }, { decision: "interested", reason: null, member_id: client.clientId }]);

  const events = await db.rows("select summary, payload, reason_code from events where tenant_id = $1 and reason_code in ('house_passed', 'house_interested') order by seq", [client.tenantId]);
  assert.deepEqual(events.map((e) => [e.reason_code, e.summary, e.payload]), [["house_passed", "The client passed on a house", null], ["house_interested", "The client marked a house as interested", null]]);
  assert.ok(!/Fixture|floods|ZZ\d/.test(JSON.stringify((await s.call("GET", "/v1/house")).body)), "nothing of it is in the house snapshot");

  // A change of mind is another row; the house shows the latest, and its history keeps both.
  s.clock.advance(1000);
  await decide(one, { decision: "interested" });
  const after = (await s.call("GET", `/v1/property/houses/${one.id}`)).body;
  assert.equal(after.house.decision.decision, "interested");
  assert.deepEqual(after.decisions.map((d) => d.decision), ["interested", "pass"]);

  // The export for whoever makes the list: the owner's, with the address and the reason.
  const forClient = await s.call("GET", "/v1/property/decisions");
  assert.deepEqual([forClient.status, forClient.body], [403, { reason: "not_permitted" }]);
  const exported = (await s.call("GET", "/v1/property/decisions", undefined, { as: "owner" })).body.decisions;
  assert.deepEqual(exported.map((d) => [d.address, d.postcode, d.decision, d.reason, d.listVersion]), [
    [one.address, one.postcode, "interested", null, "fixture-v1"],
    [two.address, two.postcode, "interested", null, "fixture-v1"],
    [one.address, one.postcode, "pass", "Fixture reason: the street floods", "fixture-v1"],
  ]);
});

test("the owner's own house has no Property room: its routes are simply not there, and the house is as it was", async () => {
  const house = await makeHouse(h);
  open.push(house);
  for (const [method, route, body] of [["GET", "/v1/property/houses"], ["GET", "/v1/property/decisions"], ["POST", IMPORT, FIXTURE_LIST], ["GET", `/v1/property/houses/${randomUUID()}`], ["GET", "/v1/property/summaries"]]) {
    const r = await house.call(method, route, body);
    assert.deepEqual([r.status, r.body], [404, { error: "not_found" }], route);
  }
  const rooms = (await house.call("GET", "/v1/house")).body.rooms.map((r) => r.id);
  assert.ok(rooms.length > 0 && !rooms.some((id) => id.endsWith(":property")));
});
