// The weekly summary: Fridays at 08:00 in London, by the scheduler's optional list of days, written by plain code.
// Every name, address and figure here is a TEST FIXTURE. No house, agent or person here is real.
//
// The machine's own time zone is set far from London on purpose, before anything reads the clock.
process.env.TZ = "Pacific/Kiritimati";

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { makeClock } from "./helpers.js";
import { fixtureLead, fixtureLeads, openClientDb, stubMailbox } from "./property-helpers.js";
import { createStubPostProvider } from "../dist/control/connectors/post.js";
import { createScheduler } from "../dist/scheduler.js";

const db = openClientDb("weekly");
before(() => db.setup());
after(() => db.close());

const AGENT = { name: "Fixture Agents", email: "sales@fixture-agents.example.test" };
const OWNER = { ownerName: "A. Fixture-Owner", ownerAddress: "9 Fixture Quill Row\nFixtureton\nZZ9 9ZZ" };
const filled = (body) => body.replace(/\[Say here, in your own words[^\]]*\]/, "I am looking for a house to buy on this road.").replace(/\[Say here how[^\]]*\]/, "You can write to me at the address above.");
const setSchedule = (client, value, version) => db.rows(
  `insert into config_versions (tenant_id, business_id, kind, key, value, version, changed_by_kind, reason) values ($1, $2, 'schedule', 'property', $3::jsonb, $4, 'system', 'test fixture')`,
  [client.tenantId, client.businessId, JSON.stringify(value), version]);

test("the schedule's list of days: Friday 08:00 in London and no other day, once, not again after a restart, on both sides of both clock changes", async () => {
  assert.equal(new Date("2027-03-26T12:00:00Z").getTimezoneOffset(), -840, "this test really is running fourteen hours ahead of London");
  const client = await db.newClient(); // seeded: { live: true, daily_at: "08:00", days: [5] }
  const clock = makeClock(new Date("2027-03-25T08:00:00Z"));
  const started = [];
  const make = () => createScheduler({ db: client.gatewayDb, tenantId: client.tenantId, now: clock.now, startRun: async (roomId) => { started.push(`${roomId} at ${clock.now().toISOString()}`); return { status: 202, runId: undefined }; } });
  let scheduler = make();
  const at = async (iso) => { clock.advance(new Date(iso).getTime() - clock.now().getTime()); return (await scheduler.tick()).map((r) => r.outcome); };

  // Thursday 25 March 2027: not a Friday.
  assert.deepEqual(await at("2027-03-25T08:00:00Z"), []);
  assert.deepEqual(await at("2027-03-25T23:59:00Z"), []);
  // Friday 26 March, winter time: London is on UTC.
  assert.deepEqual(await at("2027-03-26T07:59:00Z"), []);
  assert.deepEqual(await at("2027-03-26T08:00:00Z"), ["started"]);
  assert.deepEqual(await at("2027-03-26T12:00:00Z"), [], "once");
  scheduler = make(); // the runner restarts
  assert.deepEqual(await at("2027-03-26T12:01:00Z"), [], "not again after a restart: the day's mark is in the database");
  assert.deepEqual(await at("2027-03-26T23:59:00Z"), []);
  // Saturday to Thursday: nothing, at any hour.
  for (const day of ["27", "28", "29", "30", "31"]) assert.deepEqual(await at(`2027-03-${day}T09:00:00Z`), [], `March ${day}`);
  assert.deepEqual(await at("2027-04-01T09:00:00Z"), []);
  // Thursday 1 April 23:30 UTC is already Friday 00:30 in London (summer time), but not yet 08:00.
  assert.deepEqual(await at("2027-04-01T23:30:00Z"), []);
  // Friday 2 April: the clocks went forward on 28 March, so 08:00 in London is 07:00 UTC.
  assert.deepEqual(await at("2027-04-02T06:59:00Z"), []);
  assert.deepEqual(await at("2027-04-02T07:00:00Z"), ["started"]);
  // Friday 29 October, still summer time.
  assert.deepEqual(await at("2027-10-29T06:59:00Z"), []);
  assert.deepEqual(await at("2027-10-29T07:00:00Z"), ["started"]);
  // Friday 5 November: the clocks went back on 31 October, so 08:00 in London is 08:00 UTC again.
  assert.deepEqual(await at("2027-11-05T07:00:00Z"), [], "07:00 UTC is only 07:00 in London now");
  assert.deepEqual(await at("2027-11-05T08:00:00Z"), ["started"]);
  assert.deepEqual(started, [
    `${client.room} at 2027-03-26T08:00:00.000Z`, `${client.room} at 2027-04-02T07:00:00.000Z`,
    `${client.room} at 2027-10-29T07:00:00.000Z`, `${client.room} at 2027-11-05T08:00:00.000Z`,
  ]);
  const days = await db.rows("select (created_at at time zone 'Europe/London')::date::text as day, to_char(created_at at time zone 'Europe/London', 'FMDay') as weekday from events where tenant_id = $1 and type = 'scheduled' and reason_code = 'due' order by 1", [client.tenantId]);
  assert.deepEqual(days, [{ day: "2027-03-26", weekday: "Friday" }, { day: "2027-04-02", weekday: "Friday" }, { day: "2027-10-29", weekday: "Friday" }, { day: "2027-11-05", weekday: "Friday" }]);
});

test("the day is London's, not UTC's; a runner that was down on Friday does not run on Saturday; a list of days that is not valid never runs; no list means every day, as before", async () => {
  const start = async (iso, schedule) => {
    const client = await db.newClient();
    if (schedule !== undefined) await setSchedule(client, schedule, 2);
    const clock = makeClock(new Date(iso));
    const scheduler = createScheduler({ db: client.gatewayDb, tenantId: client.tenantId, now: clock.now, startRun: async () => ({ status: 202, runId: undefined }) });
    return async (to) => { if (to) clock.advance(new Date(to).getTime() - clock.now().getTime()); return (await scheduler.tick()).map((r) => r.outcome); };
  };
  // Friday 9 July 2027 23:30 UTC is Saturday 00:30 in London (summer time): it is not Friday there any more.
  assert.deepEqual(await (await start("2027-07-09T23:30:00Z"))(), []);
  // Friday 9 July 22:30 UTC is still Friday, 23:30, in London: a runner that comes up late on the day still runs it.
  assert.deepEqual(await (await start("2027-07-09T22:30:00Z"))(), ["started"]);
  // Down all Friday, up on Saturday morning: the week's run is missed, not run a day late.
  assert.deepEqual(await (await start("2027-07-10T09:00:00Z"))(), []);
  // Several days.
  const twice = await start("2027-07-05T09:00:00Z", { live: true, daily_at: "08:00", days: [1, 5] }); // a Monday
  assert.deepEqual(await twice(), ["started"]);
  assert.deepEqual(await twice("2027-07-06T09:00:00Z"), []);
  assert.deepEqual(await twice("2027-07-09T09:00:00Z"), ["started"]);
  // Sunday is 7.
  assert.deepEqual(await (await start("2027-07-11T09:00:00Z", { live: true, daily_at: "08:00", days: [7] }))(), ["started"]);
  // Not valid: nothing runs, on any day. (Never "every day" by mistake.)
  for (const days of [[], [0], [8], [5.5], ["5"], ["friday"], 5, "5", null, {}, [5, 9]]) {
    const tick = await start("2027-07-09T09:00:00Z", { live: true, daily_at: "08:00", days });
    assert.deepEqual(await tick(), [], JSON.stringify(days));
    assert.deepEqual(await tick("2027-07-10T09:00:00Z"), [], JSON.stringify(days));
  }
  // No list at all: every day, exactly as before.
  const daily = await start("2027-07-08T09:00:00Z", { live: true, daily_at: "08:00" });
  assert.deepEqual(await daily(), ["started"]);
  assert.deepEqual(await daily("2027-07-09T09:00:00Z"), ["started"]);
  assert.deepEqual(await daily("2027-07-10T09:00:00Z"), ["started"]);
});

test("the weekly summary: written by plain code on Friday morning from the room's own records, in dry run", async () => {
  const client = await db.newClient();
  const clock = makeClock(new Date("2026-11-30T10:00:00Z")); // a Monday
  const s = await db.serve(client, { clock });
  const { on, off } = await db.withHouses(s);
  // The week: one house marked interested, one passed on with a reason, an enquiry approved (dry run), a viewing left waiting, a letter approved (dry run), a viewing booked.
  await s.call("POST", `/v1/property/houses/${on[0].id}/decision`, { decision: "interested" });
  clock.advance(60_000);
  await s.call("POST", `/v1/property/houses/${on[1].id}/decision`, { decision: "pass", reason: "Fixture reason: too far from the others" });
  const enquiry = (await s.call("POST", `/v1/property/houses/${on[0].id}/messages`, { kind: "enquire", to: AGENT })).body.message;
  await s.call("POST", `/v1/property/messages/${enquiry.id}/decision`, { decision: "send", payloadHash: enquiry.payloadHash });
  const waiting = (await s.call("POST", `/v1/property/houses/${on[2].id}/messages`, { kind: "enquire", to: AGENT })).body.message;
  assert.equal(waiting.status, "waiting_for_you");
  const drafted = (await s.call("POST", `/v1/property/houses/${off[0].id}/letters`, OWNER)).body.letter;
  const letter = (await s.call("POST", `/v1/property/letters/${drafted.id}`, { body: filled(drafted.body) })).body.letter;
  await s.call("POST", `/v1/property/letters/${letter.id}/decision`, { decision: "send", payloadHash: letter.payloadHash });
  // And one viewing, confirmed by the agent for Saturday.
  assert.equal((await s.call("POST", `/v1/property/houses/${on[0].id}/viewings`, { at: "2026-12-05T10:30:00Z", how: "agent" })).status, 200);

  const scheduler = createScheduler({ db: client.gatewayDb, tenantId: client.tenantId, now: clock.now, startRun: (roomId) => s.runtime.runScheduled(roomId) }); // as index.ts wires it
  const at = async (iso) => { clock.advance(new Date(iso).getTime() - clock.now().getTime()); const r = await scheduler.tick(); await s.runtime.idle(); return r.map((x) => x.outcome); };
  assert.deepEqual(await at("2026-12-03T08:00:00Z"), [], "Thursday");
  assert.deepEqual(await at("2026-12-04T07:59:00Z"), []);
  assert.deepEqual(await at("2026-12-04T08:00:00Z"), ["started"]);
  assert.deepEqual(await at("2026-12-04T08:01:00Z"), [], "once");

  const listed = (await s.call("GET", "/v1/property/summaries")).body.summaries;
  assert.deepEqual(listed.map((x) => x.title), ["Weekly summary, week to Friday 4 December 2026"]);
  const output = (await s.call("GET", `/v1/outputs/${listed[0].id}`)).body;
  assert.deepEqual([output.roomId, output.title], [client.room, "Weekly summary, week to Friday 4 December 2026"]);
  assert.equal(output.body, [
    "# Weekly summary, week to Friday 4 December 2026",
    "",
    "Covers Friday 27 November to Friday 4 December 2026. Written by plain code from this room's own records.",
    "",
    "**Dry run.** Nothing was sent or posted this week. Where you said yes, the yes was recorded and that is all.",
    "",
    "## Viewings",
    "",
    "- Booked this week: 1",
    "- Booked in the last 30 days: 1",
    "- Booked in total: 1",
    "- Done so far: 0",
    "- Coming up: 1",
    "  - 1 Fixture Alder Row, ZZ1 1ZZ, Saturday 5 December at 10:30",
    "",
    "## Houses",
    "",
    "- On your list: 18 (8 on the market, 10 not)",
    "- New this week: 18",
    "",
    "## Your decisions this week",
    "",
    "- Interested: 1",
    "  - 1 Fixture Alder Row, ZZ1 1ZZ",
    "- Passed on: 1",
    "  - 2 Fixture Bramble Row, ZZ2 2ZZ. Your reason: Fixture reason: too far from the others",
    "",
    "## Emails to estate agents",
    "",
    "- Sent: 0",
    "- Approved in dry run, not sent: 1",
    "  - 1 Fixture Alder Row, ZZ1 1ZZ (enquiry)",
    "- Drafted and not yet approved: 1",
    "- Failed to send: 0",
    "- Replies: not known. This room does not read your mailbox. Replies come to your own inbox.",
    "",
    "## Letters to owners",
    "",
    "- Prepared: 1",
    "- Approved: 1",
    "- Posted: 0",
    "- Approved in dry run, not posted: 1",
    "  - 9 Fixture Kestrel Row, ZZ9 9ZZ",
    "- Drafted and not yet approved: 0",
    "- Failed to post: 0",
    "",
    "## Money spent this week",
    "",
    "- Titles: £0.00",
    "- Post: £0.00",
    "",
  ].join("\n"));
  assert.ok(!/Fixture-Owner|Quill|fixture-agents/.test(output.body), "no owner's name, no owner's address and no agent's email address in the summary");
  // It is a run like any other: recorded, costing nothing, with no model; and the room shows the piece of work.
  assert.deepEqual(await db.rows("select trigger, model, status, cost_gbp::float as cost from runs where tenant_id = $1", [client.tenantId]), [{ trigger: "schedule:weekly-summary", model: null, status: "done", cost: 0 }]);
  const room = (await s.call("GET", "/v1/house")).body.rooms[0];
  assert.deepEqual(room.outputs.map((o) => o.title), ["Weekly summary, week to Friday 4 December 2026"]);
  const events = JSON.stringify(await db.rows("select summary, payload from events where tenant_id = $1", [client.tenantId]));
  assert.ok(!/Fixture \w+ Row|too far from/.test(events), "nothing of the summary's words is in an event");

  // With the kill switch set, next Friday's summary is skipped and says why.
  await s.call("POST", "/v1/kill-switch", { on: true }, { as: "owner" });
  const skipped = await scheduler.tick().then(() => at("2026-12-11T08:00:00Z"));
  assert.deepEqual(skipped, ["skipped"]);
  assert.equal((await s.call("GET", "/v1/property/summaries")).body.summaries.length, 1);
  assert.match(JSON.stringify(await db.rows("select summary from events where tenant_id = $1 and type = 'scheduled'", [client.tenantId])), /Scheduled run skipped: the kill switch is set/);
  // Asked for by hand, by the owner, once it is lifted: a quiet week says so plainly.
  await s.call("POST", "/v1/kill-switch", { on: false }, { as: "owner" });
  clock.advance(8 * 24 * 60 * 60 * 1000); // Saturday 19 December
  const byHand = await s.call("POST", `/v1/rooms/${client.room}/run`, {}, { as: "owner" });
  assert.equal(byHand.status, 202);
  await s.runtime.idle();
  const quiet = (await s.call("GET", "/v1/property/summaries")).body.summaries;
  assert.deepEqual(quiet.map((x) => x.title), ["Weekly summary, week to Saturday 19 December 2026", "Weekly summary, week to Friday 4 December 2026"]);
  const body = (await s.call("GET", `/v1/outputs/${quiet[0].id}`)).body.body;
  assert.match(body, /- New this week: 0\n/);
  assert.match(body, /- Interested: 0\n- Passed on: 0\n/);
  assert.match(body, /- Approved in dry run, not sent: 0\n- Drafted and not yet approved: 1\n/, "the enquiry whose wait ran out after a day is a draft again, and still counted as not yet approved");
});

test("the weekly summary in live mode: what went, and what it cost", async () => {
  const client = await db.newClient();
  const clock = makeClock(new Date("2026-11-30T10:00:00Z"));
  const mailbox = stubMailbox();
  const post = createStubPostProvider({ costPence: 111 }); // fixture price
  const s = await db.serve(client, { clock, mode: "live", mailbox, post });
  const { on, off } = await db.withHouses(s);
  await s.call("POST", "/v1/property/letter-wording", { privacy: "FIXTURE PRIVACY WORDING. Not real wording." }, { as: "owner" });
  const blank = (await s.call("POST", `/v1/property/houses/${on[0].id}/messages`, { kind: "offer", to: AGENT, offerAmount: 170000 })).body.message;
  const offer = (await s.call("POST", `/v1/property/messages/${blank.id}`, { body: blank.body.replace(/\n\n\[[^\]]+\]/, "") })).body.message;
  assert.deepEqual((await s.call("POST", `/v1/property/messages/${offer.id}/decision`, { decision: "send", payloadHash: offer.payloadHash })).body, { status: "sent" });
  const drafted = (await s.call("POST", `/v1/property/houses/${off[0].id}/letters`, OWNER)).body.letter;
  const letter = (await s.call("POST", `/v1/property/letters/${drafted.id}`, { body: filled(drafted.body) })).body.letter;
  assert.deepEqual((await s.call("POST", `/v1/property/letters/${letter.id}/decision`, { decision: "send", payloadHash: letter.payloadHash })).body, { status: "sent" });
  clock.advance(new Date("2026-12-04T08:00:00Z").getTime() - clock.now().getTime());
  assert.equal((await s.call("POST", `/v1/rooms/${client.room}/run`, {}, { as: "owner" })).status, 202);
  await s.runtime.idle();
  const [summary] = (await s.call("GET", "/v1/property/summaries")).body.summaries;
  const body = (await s.call("GET", `/v1/outputs/${summary.id}`)).body.body;
  assert.ok(!/Dry run/.test(body));
  assert.match(body, /## Emails to estate agents\n\n- Sent: 1\n  - 1 Fixture Alder Row, ZZ1 1ZZ \(offer of £170,000\)\n- Drafted and not yet approved: 0\n- Failed to send: 0\n/);
  assert.match(body, /## Letters to owners\n\n- Prepared: 1\n- Approved: 1\n- Posted: 1\n  - 9 Fixture Kestrel Row, ZZ9 9ZZ\n- Drafted and not yet approved: 0\n- Failed to post: 0\n/);
  assert.match(body, /## Money spent this week\n\n- Titles: £0\.00\n- Post: £1\.11\n/);
  // The client may read the summaries; a run by hand is the owner's or the client's, not a viewer's.
  assert.equal((await s.call("GET", "/v1/property/summaries", undefined, { as: "client" })).status, 200);
});

test("the weekly summary with leads: how many by each rating, the letters prepared, approved and posted, the emails sent and the viewings booked", async () => {
  const client = await db.newClient();
  const clock = makeClock(new Date("2026-11-30T10:00:00Z")); // a Monday
  const mailbox = stubMailbox();
  const post = createStubPostProvider({ costPence: 111 }); // fixture price
  const s = await db.serve(client, { clock, mode: "live", mailbox, post });
  await db.withHouses(s);
  await s.call("POST", "/v1/property/letter-wording", { privacy: "FIXTURE PRIVACY WORDING. Not real wording." }, { as: "owner" });
  // A list from before the week, then this week's: 40 leads, of which one is new, and one of the old ones is no longer named.
  const leads = fixtureLeads(40);
  clock.advance(-14 * 24 * 60 * 60 * 1000);
  assert.equal((await s.call("POST", "/v1/property/leads/import", { version: "leads-v1", leads: [...leads.slice(0, 39), fixtureLead(90)], complete: true }, { as: "owner" })).status, 200);
  clock.advance(14 * 24 * 60 * 60 * 1000);
  assert.deepEqual((await s.call("POST", "/v1/property/leads/import", { version: "leads-v2", leads, complete: true }, { as: "owner" })).body.imported, { version: "leads-v2", total: 40, added: 1, changed: 0, unchanged: 39, onMarket: 5, offMarket: 35, complete: true, dropped: 1 });
  const list = async (query) => (await s.call("GET", `/v1/property/leads${query}`)).body.leads;
  // The client's own letter, with nothing left to fill in; a daily cap of 3 letters.
  await s.call("POST", "/v1/property/templates/letter", { body: "Dear {{owner_name}},\n\nI am writing to ask whether you would consider selling {{address}}. A fixture line." });
  await db.rows(`insert into config_versions (tenant_id, business_id, kind, key, value, version, changed_by_kind, reason) values ($1, $2, 'cap', 'letters_per_day', '{"limit": 3}', 2, 'system', 'test fixture')`, [client.tenantId, client.businessId]);
  // Seven letters prepared together and approved with one yes: three are posted today, four keep their yes and wait. One more is drafted alone and not approved.
  const batch = (await s.call("POST", "/v1/property/letter-batches", { n: 7, filter: {} })).body.batch;
  const yes = (await s.call("POST", `/v1/property/letter-batches/${batch.id}/decision`, { decision: "send", shownHash: batch.shownHash })).body.result;
  assert.deepEqual([yes.yes, yes.posted, yes.waiting, yes.waitingFor], [7, 3, 4, { cap_exceeded: 4 }]);
  const alone = (await list("?market=off&per=200"))[20];
  // (With the day's cap used up the gateway will not even take another letter to wait for a yes: it stays a draft until tomorrow.)
  const lone = (await s.call("POST", `/v1/property/houses/${alone.id}/letters`, { toTheOwner: true })).body;
  assert.deepEqual([lone.letter.status, lone.held], ["draft", "cap_exceeded"]);
  // An enquiry sent to an agent about a lead that is for sale, and a viewing booked for it.
  const [forSale] = await list("?market=on");
  const enquiry = (await s.call("POST", `/v1/property/houses/${forSale.id}/messages`, { kind: "enquire", to: AGENT })).body.message;
  assert.deepEqual((await s.call("POST", `/v1/property/messages/${enquiry.id}/decision`, { decision: "send", payloadHash: enquiry.payloadHash })).body, { status: "sent" });
  assert.equal((await s.call("POST", `/v1/property/houses/${forSale.id}/viewings`, { at: "2026-12-05T10:30:00Z", how: "agent" })).status, 200);
  clock.advance(new Date("2026-12-04T08:00:00Z").getTime() - clock.now().getTime());
  assert.equal((await s.call("POST", `/v1/rooms/${client.room}/run`, {}, { as: "owner" })).status, 202);
  await s.runtime.idle();
  const [summary] = (await s.call("GET", "/v1/property/summaries")).body.summaries;
  const body = (await s.call("GET", `/v1/outputs/${summary.id}`)).body.body;
  const sell = (r) => leads.filter((l) => l.sell_rating === r).length;
  const profit = (r) => leads.filter((l) => l.profit_rating === r).length;
  assert.ok(body.includes([
    "## Viewings",
    "",
    "- Booked this week: 1",
    "- Booked in the last 30 days: 1",
    "- Booked in total: 1",
    "- Done so far: 0",
    "- Coming up: 1",
    "  - 7 Fixture Siskin Row, ZZ7 7ZZ, Saturday 5 December at 10:30",
    "",
    "## Houses",
    "",
    "- On your list: 18 (8 on the market, 10 not)",
    "- New this week: 18",
    "",
    "## Leads",
    "",
    "- On your list: 40 (5 for sale, 35 not)",
    "- New this week: 1",
    "- No longer on your list: 1",
    "- By how likely they are to sell:",
    `  - 5 of 5: ${sell(5)}`,
    `  - 4 of 5: ${sell(4)}`,
    `  - 3 of 5: ${sell(3)}`,
    `  - 2 of 5: ${sell(2)}`,
    `  - 1 of 5: ${sell(1)}`,
    "- By profit:",
    `  - 4 of 5: ${profit(4)}`,
    `  - 3 of 5: ${profit(3)}`,
    `  - 2 of 5: ${profit(2)}`,
    `  - 1 of 5: ${profit(1)}`,
    "",
  ].join("\n")), body);
  assert.equal(sell(5) + sell(4) + sell(3) + sell(2) + sell(1), 40);
  assert.match(body, /## Emails to estate agents\n\n- Sent: 1\n  - 7 Fixture Siskin Row, ZZ7 7ZZ \(enquiry\)\n/);
  const lettersPart = /## Letters to owners\n\n- Prepared: 8\n- Approved: 7\n- Posted: 3\n((?: {2}- .*\n){3})- Drafted and not yet approved: 5\n- Failed to post: 0\n/.exec(body);
  assert.deepEqual(lettersPart?.[1].trim().split("\n").map((l) => l.trim()).sort(), ["- 1 Fixture Lark Row, ZZ1 1ZZ", "- 2 Fixture Wren Row, ZZ2 2ZZ", "- 3 Fixture Heron Row, ZZ3 3ZZ"], body);
  assert.match(body, /## Money spent this week\n\n- Titles: £0\.00\n- Post: £3\.33\n/);
  // (By Friday the four that waited for the day's cap had waited more than a day: their yes ran out, and they are drafts again, with the one drafted alone.)
  // It names houses by address, and never an owner: a letter to The Owner has no name to leak, and the words of no letter are in it.
  assert.ok(!/The Owner|Dear |fixture line/i.test(body));
});

test("a summary names ten letters at most under a heading, and says how many more there are", async () => {
  const client = await db.newClient();
  const clock = makeClock(new Date("2026-11-30T10:00:00Z"));
  const s = await db.serve(client, { clock });
  await s.call("POST", "/v1/property/leads/import", { version: "leads-v1", leads: fixtureLeads(40), complete: true }, { as: "owner" });
  await s.call("POST", "/v1/property/templates/letter", { body: "Dear {{owner_name}},\n\nI am writing to ask whether you would consider selling {{address}}. A fixture line." });
  const batch = (await s.call("POST", "/v1/property/letter-batches", { n: 14, filter: {} })).body.batch;
  assert.equal((await s.call("POST", `/v1/property/letter-batches/${batch.id}/decision`, { decision: "send", shownHash: batch.shownHash })).body.result.approvedNotSent, 14);
  clock.advance(new Date("2026-12-04T08:00:00Z").getTime() - clock.now().getTime());
  assert.equal((await s.call("POST", `/v1/rooms/${client.room}/run`, {}, { as: "owner" })).status, 202);
  await s.runtime.idle();
  const [summary] = (await s.call("GET", "/v1/property/summaries")).body.summaries;
  const body = (await s.call("GET", `/v1/outputs/${summary.id}`)).body.body;
  const section = body.slice(body.indexOf("## Letters to owners"), body.indexOf("## Money spent"));
  assert.match(section, /- Prepared: 14\n- Approved: 14\n- Posted: 0\n- Approved in dry run, not posted: 14\n/);
  assert.equal((section.match(/^ {2}- \d+ Fixture /gm) ?? []).length, 10);
  assert.match(section, / {2}- and 4 more\n- Drafted and not yet approved: 0\n/);
  // A room with no leads has no Leads part at all.
  assert.match(body, /## Leads\n\n- On your list: 40 \(5 for sale, 35 not\)\n- New this week: 40\n- By how likely/);
});
