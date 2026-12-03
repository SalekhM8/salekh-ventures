// The Inbox: replies the client writes down, what "needs your reply" means, the client's note on a house, the room's
// area, and the leads list's money line, sorts and "ready for a letter" count. A real Postgres.
// Every address, name and word here is a TEST FIXTURE: no house or person is real.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fixtureLead, fixtureLeads, openClientDb } from "./property-helpers.js";

const db = openClientDb("inbox");
before(() => db.setup());
after(() => db.close());

const TEMPLATE = "Dear {{owner_name}},\n\nI am writing to ask whether you would consider selling {{address}}.\n\nA fixture line about who is writing and how to reach them.";
const AGENT = { email: "sales@fixture-agents.example.test" };
const NOW = "2026-12-02T10:00:00.000Z"; // a Wednesday: the harness's own clock

async function room(leads = fixtureLeads(40)) {
  const client = await db.newClient();
  const s = await db.serve(client);
  const imported = await s.call("POST", "/v1/property/leads/import", { version: "leads-v1", leads, complete: true }, { as: "owner" });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  assert.equal((await s.call("POST", "/v1/property/templates/letter", { body: TEMPLATE })).status, 200);
  const list = async (query = "") => (await s.call("GET", `/v1/property/leads?per=200${query}`)).body;
  const post = async (route, body, o) => { const r = await s.call("POST", route, body, o); assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.body)}`); return r.body; };
  const house = async (lead, o) => (await s.call("GET", `/v1/property/houses/${lead.id}`, undefined, o)).body;
  const inbox = async (o) => (await s.call("GET", "/v1/property/inbox", undefined, o)).body;
  const reply = (lead, body, o) => s.call("POST", `/v1/property/houses/${lead.id}/replies`, body, o);
  const at = () => new Date(s.clock.now().getTime()).toISOString();
  return { client, s, off: (await list("&market=off")).leads, on: (await list("&market=on")).leads, list, post, house, inbox, reply, at };
}
const said = (how, from, text, at = NOW) => ({ at, how, from, said: text });

test("a reply is written down by the client or by the owner for them: when, how, from whom, what was said, and nothing else", async () => {
  const r = await room();
  const other = await room();
  const lead = r.off[0];
  assert.deepEqual([(await r.house(lead)).replies, (await r.house(lead)).needsReply, (await r.inbox()).conversations], [[], false, []]);

  const first = await r.reply(lead, said("phone", "owner", "  Fixture: she rang and may sell in the spring.  "));
  assert.equal(first.status, 200);
  const { id, ...rest } = first.body.reply;
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(rest, { propertyId: lead.id, at: NOW, how: "phone", from: "owner", said: "Fixture: she rang and may sell in the spring.", source: "recorded", recordedAt: NOW, dealtAt: null, mayChange: true });
  assert.equal((await r.reply(lead, said("email", "agent", "Fixture: the owner's reply by email.", "2026-11-28T09:15:00Z"), { as: "owner" })).status, 200);

  // What is refused, and stored nothing.
  for (const [bad, why] of [
    [{ ...said("phone", "owner", "x"), name: "A Fixture Name" }, /nothing else: name/], [{ ...said("phone", "owner", "x"), telephone: "07000 000000" }, /nothing else/],
    [said("fax", "owner", "x"), /how must be/], [said("phone", "neighbour", "x"), /from must be/], [said("phone", "owner", "   "), /said must be/], [said("phone", "owner", "x".repeat(2001)), /at most 2000/],
    [said("phone", "owner", "x", "2026-12-02T10:11:00Z"), /ahead of now/], [said("phone", "owner", "x", "2025-12-01T10:00:00Z"), /12 months ago/], [said("phone", "owner", "x", "2 December"), /date and time/],
    [{ how: "phone", from: "owner", said: "x" }, /date and time/],
  ]) {
    const refused = await r.reply(lead, bad);
    assert.equal(refused.status, 422, JSON.stringify(bad).slice(0, 80));
    assert.match(refused.body.reason, why);
  }
  assert.equal((await r.reply(lead, said("phone", "owner", "x".repeat(2000), "2026-12-02T10:05:00Z"))).status, 200, "2,000 characters is allowed, and so is a clock a few minutes ahead");
  assert.equal((await r.reply({ id: "00000000-0000-4000-8000-000000000000" }, said("phone", "owner", "x"))).status, 404);
  assert.equal((await other.reply(lead, said("phone", "owner", "x"))).status, 404, "another tenant's house is unknown");
  assert.equal((await r.reply(lead, said("phone", "owner", "x"), { as: null })).status, 401);

  // The house carries them, in the order they came; the inbox has one conversation for it, which needs a reply.
  const opened = await r.house(lead);
  assert.deepEqual(opened.replies.map((x) => [x.at, x.how, x.from, x.said.slice(0, 12)]), [
    ["2026-11-28T09:15:00.000Z", "email", "agent", "Fixture: the"], [NOW, "phone", "owner", "Fixture: she"], ["2026-12-02T10:05:00.000Z", "phone", "owner", "xxxxxxxxxxxx"]]);
  assert.equal(opened.needsReply, true);
  const box = await r.inbox();
  assert.deepEqual([box.total, box.needsReply, box.shown, box.conversations.length], [1, 1, 200, 1]);
  const { last, ...conversation } = box.conversations[0];
  assert.deepEqual(conversation, { id: lead.id, address: lead.address, postcode: lead.postcode, market: "off", priceKind: null, needsReply: true, at: "2026-12-02T10:05:00.000Z", emails: 0, letters: 0, replies: 3 });
  assert.deepEqual([last.type, last.how, last.from, last.text.length <= 160], ["reply", "phone", "owner", true]);
  assert.deepEqual([(await other.inbox()).total, (await other.s.call("GET", `/v1/property/houses/${lead.id}`)).status], [0, 404], "nothing of it is in another tenant's room");

  // Who wrote it is kept; the events say that something was written down and nothing of what.
  const stored = await db.rows("select source, recorded_by, how, from_whom from property_replies where tenant_id = $1 order by received_at", [r.client.tenantId]);
  assert.deepEqual(stored.map((x) => [x.source, x.recorded_by]), [["recorded", r.client.ownerId], ["recorded", r.client.clientId], ["recorded", r.client.clientId]]);
  const events = await db.rows("select reason_code, summary, payload from events where tenant_id = $1 and reason_code like 'reply_%' order by seq", [r.client.tenantId]);
  assert.deepEqual([...new Set(events.map((e) => `${e.reason_code}|${e.summary}`))], ["reply_recorded|A reply was written down for a house"]);
  assert.ok(!JSON.stringify(events).includes("Fixture") && !JSON.stringify(events).includes(lead.address), "an event carries neither the words nor the house");
});

test("a reply is corrected or taken away by whoever wrote it down, or by the client; taken away, its words are blanked and the row is kept", async () => {
  const r = await room();
  const lead = r.off[0];
  const mine = (await r.reply(lead, said("phone", "owner", "Fixture: typed by the client."))).body.reply;
  const theirs = (await r.reply(lead, said("post", "owner", "Fixture: typed by the owner of the house.", "2026-12-02T10:05:00Z"), { as: "owner" })).body.reply;
  const fix = (reply, body, o) => r.s.call("POST", `/v1/property/replies/${reply.id}`, body, o);
  const remove = (reply, o) => r.s.call("POST", `/v1/property/replies/${reply.id}/remove`, {}, o);

  // The owner sees the client's reply as not theirs to change; the client may change either.
  const asOwner = (await r.house(lead, { as: "owner" })).replies;
  assert.deepEqual(asOwner.map((x) => x.mayChange), [false, true]);
  assert.deepEqual([(await fix(mine, { said: "changed" }, { as: "owner" })).body.reason, (await remove(mine, { as: "owner" })).body.reason], ["not_yours", "not_yours"]);
  const corrected = await fix(theirs, { said: "Fixture: put right by the client.", how: "in_person" });
  assert.deepEqual([corrected.status, corrected.body.reply.said, corrected.body.reply.how, corrected.body.reply.from, corrected.body.reply.at], [200, "Fixture: put right by the client.", "in_person", "owner", "2026-12-02T10:05:00.000Z"]);
  for (const bad of [{}, { said: "" }, { how: "fax" }, { name: "A Fixture Name" }, { at: "2026-12-03T10:00:00Z" }]) assert.equal((await fix(mine, bad)).status, 422, JSON.stringify(bad));
  assert.equal((await fix({ id: "00000000-0000-4000-8000-000000000000" }, { said: "x" })).status, 404);

  assert.equal((await remove(mine, { as: null })).status, 401);
  assert.equal((await r.s.call("POST", `/v1/property/replies/${mine.id}/remove`, { why: "x" })).status, 422);
  assert.equal((await remove(mine)).status, 200);
  assert.deepEqual([(await remove(mine)).body.reason, (await fix(mine, { said: "again" })).body.reason], ["already_removed", "already_removed"]);
  assert.deepEqual((await r.house(lead)).replies.map((x) => x.id), [theirs.id], "a reply taken away is no longer shown");
  const kept = await db.rows("select said, removed_at is not null as removed, removed_by from property_replies where property_reply_id = $1", [mine.id]);
  assert.deepEqual(kept, [{ said: "", removed: true, removed_by: r.client.clientId }]);
  // Take the last one away and the house has no conversation left.
  assert.equal((await remove(theirs, { as: "owner" })).status, 200);
  assert.deepEqual([(await r.inbox()).total, (await r.house(lead)).needsReply], [0, false]);
});

test("needs your reply: until the client writes again, records a viewing, passes on the house, or marks it dealt with", async () => {
  const r = await room();
  const [a, b, c, d] = r.off;
  const sale = r.on[0];
  const needs = async (lead) => (await r.house(lead)).needsReply;
  const later = (ms = 60 * 60 * 1000) => { r.s.clock.advance(ms); return r.at(); };

  // Dealt with.
  await r.reply(a, said("phone", "owner", "Fixture reply one."));
  assert.equal(await needs(a), true);
  assert.equal((await r.s.call("POST", `/v1/property/houses/${a.id}/dealt-with`, { note: "x" })).status, 422);
  assert.deepEqual((await r.s.call("POST", `/v1/property/houses/${a.id}/dealt-with`, {})).body, { ok: true, replies: 1 });
  assert.deepEqual([await needs(a), (await r.s.call("POST", `/v1/property/houses/${a.id}/dealt-with`, {})).body.reason, (await r.house(a)).replies[0].dealtAt], [false, "nothing_to_deal_with", NOW]);
  // A new reply asks again; a letter drafted after it answers it.
  assert.equal((await r.reply(a, said("phone", "owner", "Fixture reply two.", later()))).status, 200);
  assert.equal(await needs(a), true);
  later();
  await r.post(`/v1/property/houses/${a.id}/letters`, { toTheOwner: true });
  assert.equal(await needs(a), false);
  // A reply written down today that came before the letter was drafted does not ask either: the client has written since.
  assert.equal((await r.reply(a, said("post", "owner", "Fixture reply, dated before the letter.", "2026-12-02T10:30:00Z"))).status, 200);
  assert.equal(await needs(a), false);

  // An email to the agent answers a reply about a house that is for sale.
  await r.reply(sale, said("email", "agent", "Fixture: the agent wrote back.", later()));
  assert.equal(await needs(sale), true);
  later();
  await r.post(`/v1/property/houses/${sale.id}/messages`, { kind: "enquire", to: AGENT });
  assert.equal(await needs(sale), false);

  // A viewing recorded; a pass.
  await r.reply(b, said("phone", "owner", "Fixture: come and see it.", later()));
  await r.reply(c, said("phone", "owner", "Fixture: not selling.", r.at()));
  later();
  await r.post(`/v1/property/houses/${b.id}/viewings`, { at: "2026-12-09T10:30:00Z", how: "owner" });
  await r.post(`/v1/property/houses/${c.id}/decision`, { decision: "pass", reason: "A fixture reason." });
  assert.deepEqual([await needs(b), await needs(c)], [false, false]);
  // One that still asks.
  await r.reply(d, said("text", "owner", "Fixture: ring me back.", later()));

  // The inbox: those that need a reply first, then the newest; the counts are of all of them.
  const box = await r.inbox();
  assert.deepEqual([box.total, box.needsReply, box.conversations.map((x) => [x.id, x.needsReply])], [5, 1, [[d.id, true], [b.id, false], [c.id, false], [sale.id, false], [a.id, false]]]);
  const of = (lead) => box.conversations.find((x) => x.id === lead.id);
  assert.deepEqual([of(a).letters, of(a).replies, of(a).last.type, of(a).last.status, of(sale).emails, of(sale).last.type, of(sale).last.kind, of(sale).priceKind], [1, 3, "letter", "waiting_for_you", 1, "email", "enquire", "asking"]);
  // The pipeline: a house that was replied about, and nothing more, stands at "replied"; the flag says which still ask.
  const pipeline = (await r.s.call("GET", "/v1/property/pipeline")).body;
  const stage = Object.fromEntries(pipeline.stages.map((st) => [st.stage, st.houses.map((h) => [h.id, h.needsReply])]));
  assert.deepEqual([stage.replied, stage.viewing_booked, stage.passed, stage.waiting.map((x) => x[0]).sort()], [[[d.id, true]], [[b.id, false]], [[c.id, false]], [a.id, sale.id].sort()]);
  // A viewer of nothing: the inbox is a read for the owner too, and writes nothing.
  assert.deepEqual(await r.inbox({ as: "owner" }), box);
  assert.equal((await r.s.call("GET", "/v1/property/inbox", undefined, { as: null })).status, 401);
  assert.equal((await r.s.call("POST", "/v1/property/inbox", {})).status, 404);
});

test("the client's note on a house: one a house, saved and replaced, read with the house and by nobody else's tenant", async () => {
  const r = await room();
  const other = await room();
  const lead = r.off[0];
  const save = (body, o, to = lead) => r.s.call("POST", `/v1/property/houses/${to.id}/note`, body, o);
  assert.equal((await r.house(lead)).note, null);
  const saved = await save({ note: "  Fixture note: corner plot, check the side access.  " });
  assert.deepEqual([saved.status, saved.body], [200, { note: { text: "Fixture note: corner plot, check the side access.", savedAt: NOW } }]);
  r.s.clock.advance(60_000);
  assert.equal((await save({ note: "Fixture note, changed by the owner of the house." }, { as: "owner" })).status, 200);
  assert.deepEqual((await r.house(lead)).note, { text: "Fixture note, changed by the owner of the house.", savedAt: "2026-12-02T10:01:00.000Z" });
  assert.deepEqual(await db.rows("select count(*)::int as n, max(updated_by::text) as by from property_notes where tenant_id = $1", [r.client.tenantId]), [{ n: 1, by: r.client.ownerId }], "one note a house, changed in place");
  for (const bad of [{}, { note: 5 }, { note: "x".repeat(4001) }, { note: "x", name: "A Fixture Name" }]) assert.equal((await save(bad)).status, 422, JSON.stringify(bad).slice(0, 60));
  assert.equal((await save({ note: "x".repeat(4000) })).status, 200);
  assert.deepEqual([(await save({ note: "x" }, { as: null })).status, (await other.s.call("POST", `/v1/property/houses/${lead.id}/note`, { note: "x" })).status, (await save({ note: "x" }, undefined, { id: "not-an-id" })).status], [401, 404, 404]);
  // Saving nothing clears it.
  assert.deepEqual([(await save({ note: "   " })).body, (await r.house(lead)).note], [{ note: null }, null]);
  const events = await db.rows("select summary, payload from events where tenant_id = $1 and reason_code = 'note_saved'", [r.client.tenantId]);
  assert.ok(events.length >= 3 && events.every((e) => e.summary === "A note on a house was saved") && !JSON.stringify(events).includes("Fixture"));
});

test("the room's area: the owner's to set, shown with the houses, nothing when unset", async () => {
  const r = await room(fixtureLeads(3));
  const area = async () => (await r.s.call("GET", "/v1/property/houses")).body.area;
  const set = (body, o = { as: "owner" }) => r.s.call("POST", "/v1/property/area", body, o);
  assert.equal(await area(), null);
  assert.deepEqual([(await set({ area: "North West" }, {})).status, (await set({ area: "  North West " })).body, await area()], [403, { ok: true, area: "North West" }, "North West"]);
  for (const bad of [{}, { area: "" }, { area: 5 }, { area: "x".repeat(41) }, { area: "North\nWest" }, { area: "North West", colour: "red" }]) assert.equal((await set(bad)).status, 422, JSON.stringify(bad));
  assert.deepEqual([(await set({ area: null })).body, await area()], [{ ok: true, area: null }, null]);
});

const levels = (light, full, heavy) => [{ label: "Light works", per_m2: 175, works: 10000, max_price: light }, { label: "Full refurbishment", per_m2: 350, works: 20000, max_price: full }, { label: "Heavy works", per_m2: 525, works: 30000, max_price: heavy }];

test("the leads list carries each lead's money figures, and can be read best first, by most room under the price, or by done-up value", async () => {
  const leads = [
    fixtureLead(0, { market: "on", price: 100000, most_to_pay: 112000, done_up_value: 186000 }),
    fixtureLead(1, { market: "on", price: 80000, most_to_pay_levels: levels(107000, 95000, 83000) }),
    fixtureLead(2, { market: "on", price: 130000 }),
    fixtureLead(3, { most_to_pay_levels: levels(145000, 131000, 117000), done_up_value: 209000 }),
    fixtureLead(4),
    fixtureLead(5, { market: "on", price: 150000, most_to_pay: 140000, done_up_value: 250000 }),
    fixtureLead(6, { market: "on", price: 90000, most_to_pay_levels: [{ label: "Full refurbishment", per_m2: 350, works: 20000, max_price: 92000 }] }),
  ];
  const r = await room(leads);
  const ranks = async (query) => (await r.list(query)).leads.map((l) => l.rank);
  const best = (await r.list()).leads;
  assert.deepEqual(best.map((l) => [l.rank, l.price, l.mostToPay, l.mostToPayLow, l.mostToPayHigh, l.doneUpValue]), [
    [1, 100000, 112000, null, null, 186000], [2, 80000, null, 83000, 107000, null], [3, 130000, null, null, null, null], [4, null, null, 117000, 145000, 209000],
    [5, null, null, null, null, null], [6, 150000, 140000, null, null, 250000], [7, 90000, null, 92000, 92000, null]]);
  // Room under the price: 15,000 (a full refurbishment's figure, where no photos were read), 12,000, 2,000 (the only level given), -10,000; then the rest, best first.
  assert.deepEqual(await ranks("&sort=room"), [2, 1, 7, 6, 3, 4, 5]);
  assert.deepEqual(await ranks("&sort=value"), [6, 4, 1, 2, 3, 5, 7]);
  assert.deepEqual([await ranks("&sort=rank"), await ranks("&sort=room&market=on"), await ranks("&sort=value&market=off")], [[1, 2, 3, 4, 5, 6, 7], [2, 1, 7, 6, 3], [4, 5]]);
  // A page is always the same page: two at a time is the whole list in the same order.
  for (const sort of ["rank", "room", "value"]) {
    const paged = [];
    for (let page = 1; page <= 4; page += 1) paged.push(...(await r.s.call("GET", `/v1/property/leads?sort=${sort}&per=2&page=${page}`)).body.leads.map((l) => l.rank));
    assert.deepEqual(paged, await ranks(`&sort=${sort}`), sort);
  }
  for (const bad of ["price", "rank desc", "room;drop"]) assert.equal((await r.s.call("GET", `/v1/property/leads?sort=${encodeURIComponent(bad)}`)).status, 422, bad);
});

test("ready for a letter: the leads a letter would be prepared for now, so the count falls as letters are written", async () => {
  const r = await room([...fixtureLeads(20), { ...fixtureLead(30), a: "Fixture Wren Row, ZZ3 3ZZ", pc: "ZZ3 3ZZ", num: "" }]);
  const ready = async (query = "") => (await r.list(`&ready=letter${query}`)).total;
  const letterNext = r.off.filter((l) => l.next === "Send a letter");
  const all = r.off.length - 1; // every house that is not for sale, but for the one with no house number
  assert.deepEqual([await ready(), await ready("&next=Send%20a%20letter"), (await r.list("&ready=letter&market=on")).total], [all, letterNext.length - 1, 0]);
  assert.equal((await r.s.call("GET", "/v1/property/leads?ready=email")).status, 422);

  // A letter drafted, a house passed on, and a letter the client said no to: none of the three is ready any more.
  await r.post(`/v1/property/houses/${letterNext[0].id}/letters`, { toTheOwner: true });
  await r.post(`/v1/property/houses/${letterNext[1].id}/decision`, { decision: "pass", reason: "A fixture reason." });
  const unwanted = (await r.post(`/v1/property/houses/${letterNext[2].id}/letters`, { toTheOwner: true })).letter;
  await r.post(`/v1/property/letters/${unwanted.id}/decision`, { decision: "dont_send" });
  assert.deepEqual([await ready(), await ready("&next=Send%20a%20letter")], [all - 3, letterNext.length - 4]);
  // It is what letters prepared together would cover: ask for more than there are and that many are made, and none is left.
  const batch = (await r.post("/v1/property/letter-batches", { n: 200, filter: { next: "Send a letter" } })).batch;
  assert.deepEqual([batch.prepared, await ready("&next=Send%20a%20letter")], [letterNext.length - 4, 0]);
  // Set aside together, they are ready again.
  await r.post(`/v1/property/letter-batches/${batch.id}/decision`, { decision: "dont_send" });
  assert.equal(await ready("&next=Send%20a%20letter"), letterNext.length - 4);
});
