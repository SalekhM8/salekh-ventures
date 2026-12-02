// Sending without asking (the client's standing instruction), the client's settings, and the emails that tell the
// client something. A real Postgres; the mailbox, the post, the title register and the notice sender are fakes in memory.
// Every name, address and figure here is a TEST FIXTURE. No house, agent, owner or person here is real.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { FIXTURE_LIST, openClientDb, stubMailbox } from "./property-helpers.js";
import * as control from "../dist/control.js";
import { autoAgentEmailAction, autoAgentEmailPayload, autoLetterAction, autoTitleAction, createActionTypeRegistry, propertyActions, propertyAutoActions } from "../dist/control/action-types.js";
import { createStubPostProvider } from "../dist/control/connectors/post.js";
import { createStubTitleProvider } from "../dist/control/connectors/title.js";
import { createResendNotifier, createStubNotifier, houseUrlFromEnv, notifierFromEnv, noticeText } from "../dist/property/notices.js";
import { DEFAULT_SETTINGS, matchesRules } from "../dist/property/settings.js";

const db = openClientDb("auto");
before(() => db.setup());
after(() => db.close());

const clone = (v) => JSON.parse(JSON.stringify(v));
const MIN = 60_000;
const HOUR = 60 * MIN;
const registry = createActionTypeRegistry([...propertyActions, ...propertyAutoActions]);
/** A house that is new to the list: on the market, with an agent's address from the list and a profit rating. */
const onHouse = (n, over = {}) => ({ ...clone(FIXTURE_LIST[0]), a: `${100 + n} Fixture Auto Row, ZZ1 1ZZ`, profit_rating: 4, agent_name: "Fixture Agents", agent_email: `sales${n}@fixture-agents.example.test`, ...over });
const offHouse = (n, over = {}) => ({ ...clone(FIXTURE_LIST[8]), a: `${200 + n} Fixture Auto Row, ZZ9 9ZZ`, profit_rating: 4, ...over });
const LETTER_WORDS = "Dear {{owner_name}},\n\nI am writing to ask whether you would consider selling {{address}}.\n\nI live nearby and I am looking for a house on this road.";
const OWNER = { ownerName: "A. Fixture-Owner", ownerAddress: "9 Fixture Quill Row\nFixtureton\nZZ9 9ZZ" };
const PRIVACY = "FIXTURE PRIVACY WORDING. Not real wording: a stand-in so that the tests can post a letter to a stub.";

/** A client's room, live, with the fixture list already in it (so every one of those houses was there BEFORE anything is switched on). */
async function room(opts = {}) {
  const mailbox = opts.mailbox === undefined ? stubMailbox() : opts.mailbox;
  const notifier = opts.notifier === undefined ? createStubNotifier() : opts.notifier;
  const client = opts.client ?? (await db.newClient());
  const s = await db.serve(client, { mode: "live", ...opts, mailbox, notifier });
  const list = clone(FIXTURE_LIST);
  if (!opts.client) await db.withHouses(s, list);
  const settings = (body, o) => s.call("POST", "/v1/property/settings", body, o);
  const view = async (o) => (await s.call("GET", "/v1/property/settings", undefined, o)).body;
  const tick = () => s.runtime.property.tick();
  let version = 1;
  /** New houses arrive: the list is imported again with them added. */
  const arrive = async (...houses) => {
    list.push(...houses);
    version += 1;
    const done = await s.call("POST", `/v1/property/import?version=fixture-v${version}`, list, { as: "owner" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    return done.body.imported;
  };
  const houseOf = async (h) => (await s.call("GET", "/v1/property/houses")).body.houses.find((x) => `${x.address}, ${x.postcode}` === h.a);
  const messages = (where = "") => db.rows(`select m.*, p.address from property_messages m join properties p on p.property_id = m.property_id where m.tenant_id = $1 ${where} order by m.created_at, p.address`, [client.tenantId]);
  const letters = (where = "") => db.rows(`select l.*, p.address from property_letters l join properties p on p.property_id = l.property_id where l.tenant_id = $1 ${where} order by l.created_at, p.address`, [client.tenantId]);
  const rung = async (type) => (await db.rows("select value from config_versions where tenant_id = $1 and kind = 'rung' and key = $2 order by version desc limit 1", [client.tenantId, type.name]))[0]?.value.rung ?? 1;
  const setCap = (key, limit) => control.setConfig(client.uiDb, { tenantId: client.tenantId, businessId: client.businessId, kind: "cap", key, value: { limit }, memberId: client.ownerId, reason: "fixture" });
  /** Everything an enquiry switch stands on, then the switch itself. */
  const enquiriesOn = async (limit = 3) => {
    assert.equal((await s.call("POST", "/v1/property/templates/enquire/confirm")).status, 200);
    assert.equal((await settings({ limits: { agentEmailsPerDay: limit }, rules: { minProfitRating: 3 } })).status, 200);
    const on = await settings({ auto: { enquire: true } });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    return on.body;
  };
  return { client, s, mailbox, notifier, settings, view, tick, arrive, houseOf, messages, letters, rung, setCap, enquiriesOn, list };
}

// ---- the control layer: who may give a standing instruction, and for what ----

test("a standing instruction: only for the three action types marked for it, only by a member who may approve, rung 3 on and rung 2 off", async () => {
  const client = await db.newClient();
  const base = { tenantId: client.tenantId, businessId: client.businessId, reason: "fixture" };
  // The ceilings in code. The hand-approved three stay at rung 2 whatever anyone sets; the three twins stop at rung 3.
  assert.deepEqual(propertyActions.map((t) => [t.name, t.maxRung, t.standing === true]), [["property.send_agent_email", 2, false], ["property.post_letter", 2, false], ["property.buy_title", 2, false]]);
  assert.deepEqual(propertyAutoActions.map((t) => [t.name, t.maxRung, t.standing === true]), [["property.send_agent_email_auto", 3, true], ["property.post_letter_auto", 3, true], ["property.buy_title_auto", 3, true]]);
  // An offer has no automatic twin: the automatic email's shape cannot be an offer and cannot carry a figure.
  const ok = { message_id: client.tenantId, property_id: client.tenantId, kind: "enquire", to: "sales@fixture-agents.example.test", subject: "S", body: "B" };
  assert.equal(autoAgentEmailPayload.safeParse(ok).success, true);
  assert.equal(autoAgentEmailPayload.safeParse({ ...ok, kind: "viewing" }).success, true);
  assert.equal(autoAgentEmailPayload.safeParse({ ...ok, kind: "offer" }).success, false);
  assert.equal(autoAgentEmailPayload.safeParse({ ...ok, offer_amount: 100000 }).success, false);

  const readRung = async (name) => (await db.rows("select value from config_versions where tenant_id = $1 and kind = 'rung' and key = $2 order by version desc limit 1", [client.tenantId, name]))[0]?.value.rung ?? 1;
  // Nothing is seeded for the twins: they start at rung 1, where nothing is ever carried out.
  for (const t of propertyAutoActions) assert.equal(await readRung(t.name), 1, t.name);
  // The owner of a client's tenant may not approve, so may not give the instruction. Nor a made-up member.
  await assert.rejects(control.setStandingRung(client.uiDb, registry, { ...base, actionType: autoAgentEmailAction.name, memberId: client.ownerId, on: true }), (err) => err.code === "not_permitted");
  await assert.rejects(control.setStandingRung(client.uiDb, registry, { ...base, actionType: autoAgentEmailAction.name, memberId: client.tenantId, on: true }), (err) => err.code === "not_permitted");
  // Never for an action type that is not marked for it: the hand-approved email (which carries offers) above all.
  for (const t of propertyActions) await assert.rejects(control.setStandingRung(client.uiDb, registry, { ...base, actionType: t.name, memberId: client.clientId, on: true }), (err) => err.code === "not_standing", t.name);
  await assert.rejects(control.setStandingRung(client.uiDb, registry, { ...base, actionType: "property.nothing", memberId: client.clientId, on: true }), (err) => err.code === "unknown_action_type");
  await assert.rejects(control.setStandingRung(client.uiDb, registry, { ...base, actionType: autoAgentEmailAction.name, memberId: client.clientId, on: true, reason: " " }), (err) => err.code === "invalid_config");
  // The gateway's own database login cannot raise a rung: the database refuses the row.
  await assert.rejects(control.setStandingRung(client.gatewayDb, registry, { ...base, actionType: autoAgentEmailAction.name, memberId: client.clientId, on: true }), (err) => err.code === "42501");
  assert.equal(await readRung(autoAgentEmailAction.name), 1);

  // The client gives it: rung 3. Given again: no new version. Taken back: rung 2. The hand-approved type is untouched throughout.
  assert.deepEqual(await control.setStandingRung(client.uiDb, registry, { ...base, actionType: autoAgentEmailAction.name, memberId: client.clientId, on: true }), { rung: 3 });
  assert.deepEqual(await control.setStandingRung(client.uiDb, registry, { ...base, actionType: autoAgentEmailAction.name, memberId: client.clientId, on: true }), { rung: 3 });
  assert.deepEqual(await control.setStandingRung(client.uiDb, registry, { ...base, actionType: autoAgentEmailAction.name, memberId: client.clientId, on: false }), { rung: 2 });
  const history = await db.rows("select value, changed_by_kind, changed_by_member from config_versions where tenant_id = $1 and kind = 'rung' and key = $2 order by version", [client.tenantId, autoAgentEmailAction.name]);
  assert.deepEqual(history.map((r) => [r.value.rung, r.changed_by_kind, r.changed_by_member === client.clientId]), [[3, "member", true], [2, "member", true]]);
  assert.equal(await readRung("property.send_agent_email"), 2);
  // An owner's ordinary promotion can never take a hand-approved type past its ceiling.
  await assert.rejects(control.promoteRung(client.uiDb, registry, { ...base, actionType: "property.send_agent_email", memberId: client.ownerId }), (err) => err.code === "hard_ceiling");
});

// ---- the settings ----

test("the settings: everything that sends is off to begin with; only the client changes them; an offer has no switch; each change is a new version", async () => {
  const r = await room();
  const first = await r.view();
  assert.deepEqual(first.settings, DEFAULT_SETTINGS);
  assert.deepEqual([first.settings.auto.enquire.on, first.settings.auto.viewing.on, first.settings.auto.letter.on, first.settings.waitMinutes, first.version, first.stopped, first.scheduled, first.mode], [false, false, false, 30, 0, false, 0, "live"]);
  assert.deepEqual(Object.keys(first.conditions), ["enquire", "viewing", "letter"]);
  // The owner reads them and cannot change them: what goes out in the client's name is the client's to decide.
  assert.equal((await r.view({ as: "owner" })).version, 0);
  assert.deepEqual([(await r.settings({ waitMinutes: 10 }, { as: "owner" })).status, (await r.settings({ waitMinutes: 10 }, { as: null })).status], [403, 401]);
  // There is no switch for an offer, and nothing else that is not a setting.
  for (const bad of [{ auto: { offer: true } }, { auto: { enquire: "yes" } }, { waitMinutes: 4 }, { waitMinutes: 1441 }, { waitMinutes: 7.5 }, { rules: { minProfitRating: 6 } }, { rules: { areas: ["not an area"] } },
    { limits: { agentEmailsPerDay: 0 } }, { limits: { moneyPencePerMonth: -1 } }, { notify: { waitingHours: 0 } }, { surprise: 1 }, { notify: { texts: true } }]) {
    assert.equal((await r.settings(bad)).status, 422, JSON.stringify(bad));
  }
  assert.equal((await r.view()).version, 0, "a refused change changes nothing");
  const saved = await r.settings({ waitMinutes: 45, rules: { minProfitRating: 4, areas: ["zz2", "ZZ1", "ZZ1"] }, limits: { agentEmailsPerDay: 4 }, notify: { weekly: false } });
  assert.equal(saved.status, 200);
  assert.deepEqual([saved.body.version, saved.body.settings.waitMinutes, saved.body.settings.rules, saved.body.settings.limits.agentEmailsPerDay, saved.body.settings.notify.weekly, saved.body.settings.notify.newHouses],
    [1, 45, { minProfitRating: 4, areas: ["ZZ1", "ZZ2"] }, 4, false, true]);
  assert.equal((await r.settings({ waitMinutes: 45 })).body.version, 1, "the same again is not a new version");
  assert.equal((await r.settings({ limits: { agentEmailsPerDay: null } })).body.version, 2);
  const kept = await db.rows("select version, changed_by from property_settings where tenant_id = $1 order by version", [r.client.tenantId]);
  assert.deepEqual(kept.map((k) => [k.version, k.changed_by === r.client.clientId]), [[1, true], [2, true]]);
  // Which houses match: a rating at or above the minimum, in one of the areas if any are named. No rating, no match. No minimum, no match.
  const m = (rules, sheet, postcode = "ZZ1 1ZZ") => matchesRules(rules, { sheet, postcode });
  assert.deepEqual([m({ minProfitRating: 3, areas: [] }, { profit_rating: 3 }), m({ minProfitRating: 3, areas: [] }, { profit_rating: 2 }), m({ minProfitRating: 3, areas: [] }, {}), m({ minProfitRating: null, areas: [] }, { profit_rating: 5 }),
    m({ minProfitRating: 3, areas: ["ZZ1"] }, { profit_rating: 5 }), m({ minProfitRating: 3, areas: ["ZZ2"] }, { profit_rating: 5 }), m({ minProfitRating: 3, areas: ["ZZ1"] }, { profit_rating: 5 }, "ZZ11 1ZZ")], [true, false, false, false, true, false, false]);
});

// ---- enquiries: each condition for the switch ----

test("enquiries cannot be switched on until every condition holds: a connected mailbox, the wording saved or confirmed by the client, a daily limit, and the rules", async () => {
  const failing = async (r) => (await r.settings({ auto: { enquire: true } }));
  const keys = (res) => { assert.equal(res.status, 409, JSON.stringify(res.body)); return res.body.reason; };
  // Dry run: there is no mailbox at all.
  const dry = await room({ mode: "dry_run" });
  await dry.s.call("POST", "/v1/property/templates/enquire/confirm");
  await dry.settings({ limits: { agentEmailsPerDay: 3 }, rules: { minProfitRating: 3 } });
  assert.equal(keys(await failing(dry)), "cannot_turn_on:enquire:mailbox");
  // Live with no mailbox connected: the same.
  const unconnected = await room({ mailbox: null });
  await unconnected.s.call("POST", "/v1/property/templates/enquire/confirm");
  await unconnected.settings({ limits: { agentEmailsPerDay: 3 }, rules: { minProfitRating: 3 } });
  assert.equal(keys(await failing(unconnected)), "cannot_turn_on:enquire:mailbox");

  const r = await room();
  assert.equal(keys(await failing(r)), "cannot_turn_on:enquire:template,limit,rules");
  assert.deepEqual((await r.view()).conditions.enquire.map((c) => [c.key, c.ok]), [["mailbox", true], ["template", false], ["limit", false], ["rules", false]]);
  await r.settings({ limits: { agentEmailsPerDay: 3 } });
  assert.equal(keys(await failing(r)), "cannot_turn_on:enquire:template,rules");
  await r.settings({ rules: { minProfitRating: 3 } });
  assert.equal(keys(await failing(r)), "cannot_turn_on:enquire:template");
  // The wording must be the CLIENT's doing. The owner cannot confirm it for them.
  assert.equal((await r.s.call("POST", "/v1/property/templates/enquire/confirm", undefined, { as: "owner" })).status, 403);
  assert.equal(keys(await failing(r)), "cannot_turn_on:enquire:template");
  // Confirming the viewing wording does nothing for enquiries, and an offer or the contact line cannot be confirmed at all.
  assert.deepEqual([(await r.s.call("POST", "/v1/property/templates/offer/confirm")).status, (await r.s.call("POST", "/v1/property/templates/contact/confirm")).status], [404, 404]);
  assert.equal((await r.s.call("POST", "/v1/property/templates/enquire/confirm")).status, 200);
  assert.deepEqual((await db.rows("select change from property_templates where tenant_id = $1 order by version", [r.client.tenantId])).map((x) => x.change), ["confirmed"]);
  const on = await failing(r);
  assert.equal(on.status, 200);
  assert.deepEqual([on.body.settings.auto.enquire.on, on.body.settings.auto.enquire.by, on.body.settings.auto.viewing.on, on.body.conditions.enquire.every((c) => c.ok)], [true, r.client.clientId, false, true]);
  assert.equal(await r.rung(autoAgentEmailAction), 3);
  // While it is on, nothing it stands on can be taken away without turning it off first.
  assert.equal((await r.settings({ limits: { agentEmailsPerDay: null } })).body.reason, "turn_it_off_first:enquire:limit");
  // Viewing requests are their own switch: the default viewing wording has a part in brackets, and saving it as it is does not help.
  assert.equal((await r.settings({ auto: { viewing: true } })).body.reason, "cannot_turn_on:viewing:template");
  assert.equal((await r.s.call("POST", "/v1/property/templates/viewing/confirm")).status, 200);
  assert.equal((await r.settings({ auto: { viewing: true } })).body.reason, "cannot_turn_on:viewing:template", "confirmed, but it still has a part in square brackets");
  assert.equal((await r.s.call("POST", "/v1/property/templates/viewing", { subject: "Viewing {{address}}", body: "Hello {{agent_name}},\n\nI would like to view {{address}}. Any weekday after four suits me.\n\nKind regards,\n{{client_name}}" })).status, 200);
  assert.equal((await r.settings({ auto: { viewing: true } })).status, 200);
  // Enquiries off again: the rung stays at 3 for as long as the other switch that shares the action type is on, then goes to 2.
  assert.equal((await r.settings({ auto: { enquire: false } })).body.settings.auto.enquire.on, false);
  assert.equal(await r.rung(autoAgentEmailAction), 3);
  await r.settings({ auto: { viewing: false } });
  assert.equal(await r.rung(autoAgentEmailAction), 2);
});

// ---- nothing that was already there ----

test("switching it on never sends anything that was there before: not an old draft, not an old house; a house that arrives afterwards is drafted, waits out the time, and goes", async () => {
  const r = await room({ client: undefined });
  // Before the switch: houses that would match (a rating and an agent from the list), and a draft waiting for a yes.
  await r.arrive(onHouse(1), onHouse(2));
  const old = await r.houseOf(onHouse(1));
  const draft = (await r.s.call("POST", `/v1/property/houses/${old.id}/messages`, { kind: "enquire" })).body.message;
  assert.equal(draft.status, "waiting_for_you");
  r.s.clock.advance(HOUR);
  const on = await r.enquiriesOn();
  assert.equal(on.scheduled, 0);
  // A long time passes. Nothing goes: the old draft still waits for its yes, the old houses are not drafted for.
  for (let i = 0; i < 4; i += 1) { r.s.clock.advance(2 * HOUR); await r.tick(); }
  assert.equal(r.mailbox.sent.length, 0);
  assert.deepEqual((await r.messages()).map((m) => [m.address, m.status, m.auto]), [["101 Fixture Auto Row", "waiting", false]]);
  // Importing the same list again adds nothing, so drafts nothing.
  await r.arrive();
  assert.equal((await r.messages()).length, 1);

  // A new house arrives.
  const counts = await r.arrive(onHouse(3));
  assert.equal(counts.added, 1);
  const made = (await r.messages("and m.auto")).at(-1);
  assert.deepEqual([made.address, made.status, made.kind, made.to_address, made.created_by === r.client.clientId, made.approval_id], ["103 Fixture Auto Row", "scheduled", "enquire", "sales3@fixture-agents.example.test", true, null]);
  assert.equal(made.auto_send_at.getTime() - made.created_at.getTime(), 30 * MIN, "the default wait is 30 minutes");
  // It is shown in the room, with when it will go.
  const house = (await r.s.call("GET", `/v1/property/houses/${(await r.houseOf(onHouse(3))).id}`)).body;
  assert.deepEqual([house.messages[0].status, house.messages[0].auto, house.messages[0].sendsAt, house.house.open[0].status], ["scheduled", true, made.auto_send_at.toISOString(), "scheduled"]);
  assert.equal((await r.view()).scheduled, 1);
  // During the wait: nothing goes.
  r.s.clock.advance(29 * MIN);
  assert.deepEqual(await r.tick(), { released: 0, stopped: 0 });
  assert.equal(r.mailbox.sent.length, 0);
  // The wait is over: it goes, once, from the client's mailbox, to the address the list gave, with the template's words.
  r.s.clock.advance(2 * MIN);
  assert.deepEqual(await r.tick(), { released: 1, stopped: 0 });
  assert.equal(r.mailbox.sent.length, 1);
  assert.deepEqual([r.mailbox.sent[0].to, r.mailbox.sent[0].subject], ["sales3@fixture-agents.example.test", "Enquiry about 103 Fixture Auto Row, ZZ1 1ZZ"]);
  const after = (await r.messages("and m.auto")).at(-1);
  assert.deepEqual([after.status, after.auto_send_at, after.approved_mode, after.from_address], ["sent", null, "live", "client@fixture-client.example.test"]);
  await r.tick();
  assert.equal(r.mailbox.sent.length, 1, "never twice");
  // On the record: an action at rung 3 under the automatic type, read back, and fixed lines in the log with no address in them.
  const actions = await db.rows("select action_type, rung, status, verified, approval_id from actions where tenant_id = $1", [r.client.tenantId]);
  assert.deepEqual(actions.map((a) => [a.action_type, a.rung, a.status, a.verified, a.approval_id]), [["property.send_agent_email_auto", 3, "executed", true, null]]);
  const events = await db.rows("select reason_code, summary, payload from events where tenant_id = $1 and reason_code like 'auto_%' order by seq", [r.client.tenantId]);
  assert.deepEqual(events.map((e) => e.reason_code), ["auto_email_scheduled", "auto_email_sent"]);
  assert.ok(!/Fixture Auto Row|fixture-agents|sales3/.test(JSON.stringify(await db.rows("select summary, payload from events where tenant_id = $1", [r.client.tenantId]))), "no address in any event");
  // The old draft is still waiting for its yes.
  assert.equal((await r.messages("and not m.auto"))[0].status, "waiting");
});

// ---- the wait, and stopping one ----

test("the wait before sending: the client can stop one, change one (it then needs a yes), or send it by hand; the wait is theirs to set", async () => {
  const r = await room();
  await r.enquiriesOn(10);
  assert.equal((await r.settings({ waitMinutes: 5 })).body.settings.waitMinutes, 5);
  await r.arrive(onHouse(1), onHouse(2), onHouse(3), onHouse(4));
  const [a, b, c, d] = (await r.messages()).map((m) => m.property_message_id);
  assert.deepEqual((await r.messages()).map((m) => [m.status, (m.auto_send_at - m.created_at) / MIN]), [["scheduled", 5], ["scheduled", 5], ["scheduled", 5], ["scheduled", 5]]);
  // The owner cannot stop or send one for the client; the client can.
  assert.equal((await r.s.call("POST", `/v1/property/messages/${a}/decision`, { decision: "dont_send" }, { as: "owner" })).status, 409);
  assert.deepEqual((await r.s.call("POST", `/v1/property/messages/${a}/decision`, { decision: "dont_send" })).body, { status: "not_sent", reason: "you_said_do_not_send" });
  // Changed: it is no longer what the template said, so it waits for a yes like anything else.
  const edited = (await r.s.call("POST", `/v1/property/messages/${b}`, { body: "Hello,\n\nIs 102 Fixture Auto Row still for sale?\n\nFixture Client" })).body.message;
  assert.deepEqual([edited.status, edited.sendsAt], ["waiting_for_you", null]);
  // Sent by hand before its time: the client's own yes, by the ordinary path.
  const view = (await r.s.call("GET", `/v1/property/houses/${(await r.houseOf(onHouse(3))).id}`)).body.messages[0];
  assert.deepEqual((await r.s.call("POST", `/v1/property/messages/${c}/decision`, { decision: "send", payloadHash: view.payloadHash })).body, { status: "sent" });
  assert.deepEqual(r.mailbox.sent.map((m) => m.to), ["sales3@fixture-agents.example.test"]);
  r.s.clock.advance(6 * MIN);
  await r.tick();
  r.s.clock.advance(HOUR);
  await r.tick();
  // Only the one that was left alone went by itself.
  assert.deepEqual(r.mailbox.sent.map((m) => m.to), ["sales3@fixture-agents.example.test", "sales4@fixture-agents.example.test"]);
  assert.deepEqual((await r.messages()).map((m) => [m.property_message_id === a ? "a" : m.property_message_id === b ? "b" : m.property_message_id === c ? "c" : "d", m.status]), [["a", "not_sent"], ["b", "waiting"], ["c", "sent"], ["d", "sent"]]);
  assert.deepEqual((await db.rows("select action_type from actions where tenant_id = $1 order by created_at", [r.client.tenantId])).map((x) => x.action_type), ["property.send_agent_email", "property.send_agent_email_auto"]);
  assert.equal(d.length, 36);
});

// ---- which houses, and who to ----

test("for each house: it must match the client's rules, the address must have come with the list or been typed by the client, one of a kind per house, never a suppressed address, never a house passed on", async () => {
  const r = await room();
  await r.enquiriesOn(20);
  await r.settings({ rules: { minProfitRating: 4, areas: ["ZZ1"] } });
  await r.s.call("POST", "/v1/property/suppressions", { kind: "email", value: "sales7@fixture-agents.example.test", reason: "fixture: asked not to be written to" });
  await r.arrive(
    onHouse(1),                                              // matches
    onHouse(2, { profit_rating: 3 }),                        // rating below the minimum
    onHouse(3, { profit_rating: undefined }),                // no rating
    onHouse(4, { a: "104 Fixture Auto Row, ZZ2 2ZZ" }),      // not in the client's areas
    onHouse(5, { agent_name: undefined, agent_email: undefined }), // no agent given
    onHouse(6, { agent_name: undefined, agent_email: undefined }), // no agent given: the owner will type one
    onHouse(7),                                              // a suppressed address
    onHouse(8),                                              // will be passed on during the wait
    onHouse(9),                                              // its rules will stop matching during the wait
    offHouse(1),                                             // not on the market: no email, and letters are off
  );
  const scheduled = async () => (await r.messages("and m.status = 'scheduled'")).map((m) => m.address).sort();
  assert.deepEqual(await scheduled(), ["101 Fixture Auto Row", "108 Fixture Auto Row", "109 Fixture Auto Row"]);
  // An address typed by the OWNER is not one an automatic email may use. Typed by the CLIENT, it is.
  const six = await r.houseOf(onHouse(6));
  await r.s.call("POST", `/v1/property/houses/${six.id}/agent`, { name: "Fixture Agents", email: "typed-by-owner@fixture-agents.example.test" }, { as: "owner" });
  assert.equal((await scheduled()).includes("106 Fixture Auto Row"), false);
  const five = await r.houseOf(onHouse(5));
  await r.s.call("POST", `/v1/property/houses/${five.id}/agent`, { name: "Fixture Agents", email: "typed-by-client@fixture-agents.example.test" });
  assert.deepEqual(await scheduled(), ["101 Fixture Auto Row", "105 Fixture Auto Row", "108 Fixture Auto Row", "109 Fixture Auto Row"]);
  // Typing it again, or importing the list again, does not make a second one: one enquiry for a house, ever.
  await r.s.call("POST", `/v1/property/houses/${five.id}/agent`, { name: "Fixture Agents", email: "typed-again@fixture-agents.example.test" });
  await r.arrive();
  assert.equal((await r.messages()).length, 4);
  // During the wait: one house is passed on, another stops matching (its rating in the list goes down), and the
  // typed address is no longer the one the draft was written to.
  const eight = await r.houseOf(onHouse(8));
  await r.s.call("POST", `/v1/property/houses/${eight.id}/decision`, { decision: "pass", reason: "fixture: too far" });
  r.list.find((h) => h.a === onHouse(9).a).profit_rating = 2;
  await r.arrive();
  r.s.clock.advance(31 * MIN);
  await r.tick();
  assert.deepEqual(r.mailbox.sent.map((m) => m.to), ["sales1@fixture-agents.example.test"]);
  assert.deepEqual((await r.messages()).map((m) => [m.address, m.status, m.not_sent_reason]).sort(), [
    ["101 Fixture Auto Row", "sent", null], ["105 Fixture Auto Row", "draft", "agent_changed"],
    ["108 Fixture Auto Row", "not_sent", "house_passed"], ["109 Fixture Auto Row", "draft", "no_longer_matches_your_rules"],
  ]);
  // A house the client already wrote to by hand gets no automatic one of that kind.
  await r.arrive(onHouse(10, { agent_name: undefined, agent_email: undefined }));
  const ten = await r.houseOf(onHouse(10));
  const byHand = (await r.s.call("POST", `/v1/property/houses/${ten.id}/messages`, { kind: "enquire", to: { name: "Fixture Agents", email: "sales10@fixture-agents.example.test" } })).body.message;
  assert.equal(byHand.status, "waiting_for_you");
  assert.deepEqual((await r.messages("and p.address = '110 Fixture Auto Row'")).map((m) => [m.status, m.auto]), [["waiting", false]]);
  r.s.clock.advance(HOUR);
  await r.tick();
  assert.equal(r.mailbox.sent.length, 1);
});

// ---- the limits ----

test("the limits: never more in a day than the client's own limit, nor than the gateway's cap; what is over waits for another day and is not dropped", async () => {
  const r = await room();
  await r.enquiriesOn(2);
  await r.arrive(onHouse(1), onHouse(2), onHouse(3));
  r.s.clock.advance(31 * MIN);
  await r.tick();
  assert.equal(r.mailbox.sent.length, 2, "the client's limit is 2 a day");
  const held = (await r.messages("and m.status = 'scheduled'"))[0];
  assert.deepEqual([held.address, held.not_sent_reason, (held.auto_send_at - r.s.clock.now()) / MIN], ["103 Fixture Auto Row", "daily_limit", 60]);
  // Later the same day: still held. One sent by hand counts against the same limit.
  r.s.clock.advance(2 * HOUR);
  await r.tick();
  assert.equal(r.mailbox.sent.length, 2);
  // The next day it goes.
  r.s.clock.advance(24 * HOUR);
  await r.tick();
  assert.deepEqual(r.mailbox.sent.map((m) => m.to), ["sales1@fixture-agents.example.test", "sales2@fixture-agents.example.test", "sales3@fixture-agents.example.test"]);

  // The gateway's own cap (5 a day, as seeded) holds whatever the client's limit says.
  const g = await room();
  await g.enquiriesOn(50);
  await g.arrive(...[1, 2, 3, 4, 5, 6].map((n) => onHouse(n)));
  g.s.clock.advance(31 * MIN);
  await g.tick();
  assert.equal(g.mailbox.sent.length, 5);
  assert.deepEqual((await g.messages("and m.status = 'scheduled'")).map((m) => [m.address, m.not_sent_reason]), [["106 Fixture Auto Row", "daily_limit"]]);
  assert.equal((await db.rows("select count(*)::int as n from proposals where tenant_id = $1 and refusal_reason = 'cap_exceeded'", [g.client.tenantId]))[0].n, 1);
  g.s.clock.advance(24 * HOUR);
  await g.tick();
  assert.equal(g.mailbox.sent.length, 6);
});

// ---- the kill switch ----

test("the kill switch stops everything, whoever sets it: what was waiting to go becomes an ordinary draft, nothing new is drafted, and nothing fires when it is cleared", async () => {
  const r = await room();
  await r.enquiriesOn(10);
  await r.arrive(onHouse(1), onHouse(2));
  assert.equal((await r.view()).scheduled, 2);
  // The client stops everything. (Only the owner can start things again.)
  assert.equal((await r.s.call("POST", "/v1/kill-switch", { on: true })).status, 200);
  assert.equal((await r.view()).stopped, true);
  // A house that arrives while everything is stopped is not drafted for.
  await r.arrive(onHouse(3));
  assert.equal((await r.messages()).length, 2);
  r.s.clock.advance(31 * MIN);
  assert.deepEqual(await r.tick(), { released: 0, stopped: 2 });
  assert.equal(r.mailbox.sent.length, 0);
  assert.deepEqual((await r.messages()).map((m) => [m.status, m.auto_send_at, m.not_sent_reason]), [["draft", null, "everything_was_stopped"], ["draft", null, "everything_was_stopped"]]);
  // Nothing can be switched on while everything is stopped.
  await r.settings({ auto: { enquire: false } });
  assert.equal((await r.settings({ auto: { enquire: true } })).body.reason, "everything_is_stopped");
  // The client cannot clear it. The owner can; and then nothing that was stopped goes by itself.
  assert.equal((await r.s.call("POST", "/v1/kill-switch", { on: false })).status, 403);
  assert.equal((await r.view()).stopped, true);
  assert.equal((await r.s.call("POST", "/v1/kill-switch", { on: false }, { as: "owner" })).status, 200);
  r.s.clock.advance(2 * HOUR);
  await r.tick();
  assert.equal(r.mailbox.sent.length, 0);
  assert.equal((await r.messages("and m.status = 'scheduled'")).length, 0);

  // Set by the owner, at the very moment one is due: the gateway refuses it and it is not left to be tried again.
  const o = await room();
  await o.enquiriesOn(10);
  await o.arrive(onHouse(1));
  o.s.clock.advance(31 * MIN);
  assert.equal((await o.s.call("POST", "/v1/kill-switch", { on: true }, { as: "owner" })).status, 200);
  await o.tick();
  await o.s.call("POST", "/v1/kill-switch", { on: false }, { as: "owner" });
  await o.tick();
  assert.equal(o.mailbox.sent.length, 0);
  assert.deepEqual((await o.messages()).map((m) => m.status), ["draft"]);
});

// ---- a condition that stops holding ----

test("when a condition stops holding the system switches it off itself: the rung goes back down, nothing waits to go, and switching it back on sends none of what was there", async () => {
  const r = await room();
  await r.enquiriesOn(10);
  await r.arrive(onHouse(1));
  // The client puts the enquiry wording back to the default: it is no longer wording they saved or confirmed.
  assert.equal((await r.s.call("POST", "/v1/property/templates/enquire", { subject: "About {{address}}", body: "Hello {{agent_name}},\n\nIs {{address}} still available?\n\n{{client_name}}" })).status, 200);
  assert.equal((await r.s.call("POST", "/v1/property/templates/enquire/reset")).status, 200);
  r.s.clock.advance(31 * MIN);
  await r.tick();
  assert.equal(r.mailbox.sent.length, 0);
  const now = await r.view();
  assert.deepEqual([now.settings.auto.enquire.on, now.scheduled], [false, 0]);
  assert.equal(await r.rung(autoAgentEmailAction), 2);
  const last = (await db.rows("select changed_by, reason from property_settings where tenant_id = $1 order by version desc limit 1", [r.client.tenantId]))[0];
  assert.deepEqual([last.changed_by, last.reason], [null, "a condition for sending without asking stopped holding"]);
  assert.deepEqual((await r.messages()).map((m) => [m.status, m.not_sent_reason]), [["draft", "switched_off"]]);
  assert.equal((await db.rows("select count(*)::int as n from events where tenant_id = $1 and reason_code = 'auto_switched_off'", [r.client.tenantId]))[0].n, 1);
  // Switched on again (the wording confirmed again). The draft from before is not sent by it, however long passes.
  await r.s.call("POST", "/v1/property/templates/enquire/confirm");
  assert.equal((await r.settings({ auto: { enquire: true } })).status, 200);
  r.s.clock.advance(3 * HOUR);
  await r.tick();
  assert.equal(r.mailbox.sent.length, 0);
  // Even a row forced back onto a timer by hand is not sent when it was drafted before the switch was turned on.
  await db.rows("update property_messages set status = 'scheduled', auto_send_at = $2 where tenant_id = $1", [r.client.tenantId, r.s.clock.now()]);
  await r.tick();
  assert.equal(r.mailbox.sent.length, 0);
  assert.deepEqual((await r.messages()).map((m) => [m.status, m.not_sent_reason]), [["draft", "switched_off"]]);
  // And the same when the house arrives with the condition already gone: nothing is drafted, and the switch goes off.
  // (Putting back the default when the default is already in force changes nothing, so the wording is changed first.)
  await r.s.call("POST", "/v1/property/templates/enquire", { subject: "About {{address}}", body: "Hello {{agent_name}},\n\nIs {{address}} still for sale?\n\n{{client_name}}" });
  await r.s.call("POST", "/v1/property/templates/enquire/reset");
  await r.arrive(onHouse(2));
  assert.deepEqual([(await r.messages()).length, (await r.view()).settings.auto.enquire.on], [1, false]);
});

// ---- an offer is never automatic ----

test("an offer never goes without a yes: no switch, no automatic shape, and the database refuses an automatic offer", async () => {
  const r = await room();
  await r.enquiriesOn(10);
  assert.equal((await r.settings({ auto: { offer: true } })).status, 422);
  assert.equal(Object.hasOwn((await r.view()).settings.auto, "offer"), false);
  const house = (await r.s.call("GET", "/v1/property/houses")).body.houses.find((h) => h.market === "on");
  const owner = [r.client.tenantId, r.client.businessId, house.id, r.client.clientId];
  await assert.rejects(db.rows("insert into property_messages (tenant_id, business_id, property_id, kind, offer_amount, offer_set_by, to_address, subject, body, status, auto, auto_send_at, created_by) values ($1, $2, $3, 'offer', 100000, $4, 'sales@fixture-agents.example.test', 'S', 'B', 'scheduled', true, now(), $4)", owner), (err) => err.code === "23514");
  await assert.rejects(db.rows("insert into property_messages (tenant_id, business_id, property_id, kind, to_address, subject, body, status, auto, auto_send_at, created_by) values ($1, $2, $3, 'enquire', 'sales@fixture-agents.example.test', 'S', 'B', 'scheduled', false, now(), $4)", owner), (err) => err.code === "23514", "only what the setting drafted can be on a timer");
  await assert.rejects(db.rows("insert into property_messages (tenant_id, business_id, property_id, kind, to_address, subject, body, status, auto, created_by) values ($1, $2, $3, 'enquire', 'sales@fixture-agents.example.test', 'S', 'B', 'scheduled', true, $4)", owner), (err) => err.code === "23514", "on a timer means it has a time");
  // An offer drafted by the client for a house that arrived after the switch is still an ordinary one: it waits for a yes.
  await r.arrive(onHouse(1));
  const one = await r.houseOf(onHouse(1));
  const offer = (await r.s.call("POST", `/v1/property/houses/${one.id}/messages`, { kind: "offer", offerAmount: 170000 })).body.message;
  assert.deepEqual([offer.auto, offer.sendsAt], [false, null]);
  r.s.clock.advance(HOUR);
  await r.tick();
  assert.deepEqual(r.mailbox.sent.map((m) => m.subject), ["Enquiry about 101 Fixture Auto Row, ZZ1 1ZZ"]);
  assert.equal((await r.messages("and m.kind = 'offer' and m.status in ('sent', 'sending', 'scheduled')")).length, 0);
});

// ---- letters ----

/** A room where letters can be posted by hand: the wording supplied, the client's own letter template, stubs for post and title. */
async function letterRoom(opts = {}) {
  const post = createStubPostProvider({ costPence: 150 }); // fixture prices, not real ones
  const title = createStubTitleProvider({ titleNumber: "ZZ123456", costPence: 700, owners: [{ name: "A. Fixture-Owner", address: ["9 Fixture Quill Row", "Fixtureton", "ZZ9 9ZZ"] }] });
  const r = await room({ post, title, ...opts });
  await r.setCap("letters_per_day", 50);
  await r.setCap("title_pence_per_day", 5000);
  assert.equal((await r.s.call("POST", "/v1/property/letter-wording", { privacy: PRIVACY }, { as: "owner" })).status, 200);
  assert.equal((await r.s.call("POST", "/v1/property/templates/letter", { body: LETTER_WORDS })).status, 200);
  const off = (await r.s.call("GET", "/v1/property/houses")).body.houses.filter((h) => h.market === "off");
  /** Post one letter by hand: drafted, approved by the client, posted by the stub. */
  const byHand = async (house, owner = OWNER) => {
    const letter = (await r.s.call("POST", `/v1/property/houses/${house.id}/letters`, owner)).body.letter;
    assert.equal(letter.status, "waiting_for_you", JSON.stringify(letter.problems));
    const done = await r.s.call("POST", `/v1/property/letters/${letter.id}/decision`, { decision: "send", payloadHash: letter.payloadHash });
    assert.deepEqual(done.body, { status: "sent" });
    return letter;
  };
  const lettersOn = () => r.settings({ auto: { letter: true } });
  const condition = async (key) => (await r.view()).conditions.letter.find((c) => c.key === key);
  return { ...r, post, title, off, byHand, lettersOn, condition };
}

test("letters cannot be switched on until ALL hold: the privacy wording, the letter wording confirmed, a post and a title service, both limits, and ten letters posted by hand with none cancelled or complained about", async () => {
  const r = await letterRoom();
  const keys = async () => { const res = await r.lettersOn(); assert.equal(res.status, 409, JSON.stringify(res.body)); return res.body.reason; };
  assert.equal(await keys(), "cannot_turn_on:letter:template,limits,record");
  assert.match((await r.condition("record")).text, /^10 letters approved by hand and posted, none cancelled or complained about \(0 so far\)$/);
  // Saved is not confirmed: for letters the client must say the wording is right as it stands.
  assert.equal((await r.condition("template")).ok, false);
  await r.s.call("POST", "/v1/property/templates/letter/confirm");
  assert.equal(await keys(), "cannot_turn_on:letter:limits,record");
  // Both limits, and the rules: one without the others is not enough.
  await r.settings({ limits: { lettersPerDay: 3 } });
  assert.equal((await r.condition("limits")).ok, false);
  await r.settings({ limits: { moneyPencePerMonth: 2000 } });
  assert.equal((await r.condition("limits")).ok, false);
  await r.settings({ rules: { minProfitRating: 3 } });
  assert.equal(await keys(), "cannot_turn_on:letter:record");
  // Nine by hand: not yet.
  for (const house of r.off.slice(0, 9)) await r.byHand(house);
  assert.match((await r.condition("record")).text, /\(9 so far\)/);
  assert.equal(await keys(), "cannot_turn_on:letter:record");
  await r.byHand(r.off[9]);
  assert.equal(r.post.posted.length, 10);
  const on = await r.lettersOn();
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.deepEqual([await r.rung(autoLetterAction), await r.rung(autoTitleAction), await r.rung(autoAgentEmailAction)], [3, 3, 1]);
  await r.settings({ auto: { letter: false } });
  assert.deepEqual([await r.rung(autoLetterAction), await r.rung(autoTitleAction)], [2, 2]);

  // A complaint: an address a letter was posted to is put on the do-not-contact list afterwards.
  r.s.clock.advance(MIN);
  await r.s.call("POST", "/v1/property/suppressions", { kind: "postal_address", value: `${r.off[0].address} ${r.off[0].postcode}`, reason: "fixture: the owner asked not to be written to" });
  assert.match((await r.condition("record")).text, /\(10 so far, 1 complained about\)/);
  assert.equal(await keys(), "cannot_turn_on:letter:record");

  // Each of the others on its own, in rooms where the record is otherwise met.
  // No privacy wording.
  const bare = await room({ post: createStubPostProvider({ costPence: 150 }), title: createStubTitleProvider({ titleNumber: "ZZ1", costPence: 700, owners: [] }) });
  assert.deepEqual((await bare.view()).conditions.letter.map((c) => [c.key, c.ok]), [["privacy", false], ["template", false], ["providers", true], ["limits", false], ["record", false]]);
  // No title service; no post service; dry run.
  for (const [opts, why] of [[{ title: null }, "no title service"], [{ post: null }, "no post service"], [{ mode: "dry_run" }, "dry run"]]) {
    const x = await room({ post: createStubPostProvider({ costPence: 150 }), title: createStubTitleProvider({ titleNumber: "ZZ1", costPence: 700, owners: [] }), ...opts });
    assert.equal((await x.view()).conditions.letter.find((c) => c.key === "providers").ok, false, why);
  }
});

test("a letter approved and then cancelled counts against the record; and with every condition met a new house's title is bought and its letter posted after the wait, within the client's limits", async () => {
  // Cancelled after its yes: in a live room with no post service an approved letter waits, and the client then says don't send.
  const c = await letterRoom({ post: null });
  const waiting = (await c.s.call("POST", `/v1/property/houses/${c.off[0].id}/letters`, OWNER)).body.letter;
  assert.equal((await c.s.call("POST", `/v1/property/letters/${waiting.id}/decision`, { decision: "send", payloadHash: waiting.payloadHash })).body.status, "approved");
  await c.s.call("POST", `/v1/property/letters/${waiting.id}/decision`, { decision: "dont_send" });
  assert.match((await c.condition("record")).text, /\(0 so far, 1 cancelled\)/);
  // One never approved and then dropped is not a cancellation.
  const d = await letterRoom({ post: null });
  const dropped = (await d.s.call("POST", `/v1/property/houses/${d.off[0].id}/letters`, OWNER)).body.letter;
  await d.s.call("POST", `/v1/property/letters/${dropped.id}/decision`, { decision: "dont_send" });
  assert.match((await d.condition("record")).text, /\(0 so far\)$/);

  const r = await letterRoom();
  await r.s.call("POST", "/v1/property/templates/letter/confirm");
  // 700 for a title and 150 to post: 850 a letter. The month's limit allows two and not a third.
  await r.settings({ limits: { lettersPerDay: 1, moneyPencePerMonth: 3 * 850 + 10 * 150 - 100 }, rules: { minProfitRating: 3 }, waitMinutes: 20 });
  for (const house of r.off) await r.byHand(house);
  r.s.clock.advance(HOUR);
  assert.equal((await r.lettersOn()).status, 200);
  // Nothing already there is touched: no title is bought for an old house.
  r.s.clock.advance(HOUR);
  await r.tick();
  assert.deepEqual([r.title.bought.length, r.post.posted.length], [0, 10]);

  await r.arrive(offHouse(1), offHouse(2), offHouse(3), offHouse(4, { profit_rating: 1 }));
  // A title for each that matches and fits under the month's money: two (2 x 850 on top of the 1,500 already spent on post), not the third.
  assert.deepEqual(r.title.bought.map((b) => b.address), ["201 Fixture Auto Row", "202 Fixture Auto Row"]);
  const made = await r.letters("and l.auto");
  assert.deepEqual(made.map((l) => [l.address, l.status, l.owner_name, l.title_number, l.title_entered_by === r.client.clientId, l.pdf !== null, (l.auto_send_at - l.created_at) / MIN]),
    [["201 Fixture Auto Row", "scheduled", "A. Fixture-Owner", "ZZ123456", true, true, 20], ["202 Fixture Auto Row", "scheduled", "A. Fixture-Owner", "ZZ123456", true, true, 20]]);
  assert.match(made[0].body, /^Dear A\. Fixture-Owner,\n\nI am writing to ask whether you would consider selling 201 Fixture Auto Row, ZZ9 9ZZ\./);
  // The same list again buys nothing more: one title for a house, ever.
  await r.arrive();
  assert.equal(r.title.bought.length, 2);
  // During the wait nothing is posted. After it: one, because the client's limit for a day is one letter... and ten went by hand today.
  r.s.clock.advance(21 * MIN);
  await r.tick();
  assert.equal(r.post.posted.length, 10);
  assert.deepEqual((await r.letters("and l.auto")).map((l) => [l.status, l.not_sent_reason]), [["scheduled", "daily_limit"], ["scheduled", "daily_limit"]]);
  // The next day: one. The day after: the other.
  r.s.clock.advance(24 * HOUR);
  await r.tick();
  assert.equal(r.post.posted.length, 11);
  r.s.clock.advance(24 * HOUR);
  await r.tick();
  assert.equal(r.post.posted.length, 12);
  assert.deepEqual(r.post.posted.slice(10).map((p) => [p.recipientName, p.recipientAddress.join("|")]), [["A. Fixture-Owner", "9 Fixture Quill Row|Fixtureton|ZZ9 9ZZ"], ["A. Fixture-Owner", "9 Fixture Quill Row|Fixtureton|ZZ9 9ZZ"]]);
  const sent = await r.letters("and l.auto");
  assert.deepEqual(sent.map((l) => [l.status, l.approved_mode, l.cost_pence, l.auto_send_at]), [["sent", "live", 150, null], ["sent", "live", 150, null]]);
  const actions = await db.rows("select action_type, rung, status from actions where tenant_id = $1 and action_type like '%_auto' order by created_at", [r.client.tenantId]);
  assert.deepEqual(actions.map((a) => [a.action_type, a.rung, a.status]), [["property.buy_title_auto", 3, "executed"], ["property.buy_title_auto", 3, "executed"], ["property.post_letter_auto", 3, "executed"], ["property.post_letter_auto", 3, "executed"]]);
  assert.ok(!/Fixture-Owner|Quill Row/.test(JSON.stringify(await db.rows("select summary, payload from events where tenant_id = $1", [r.client.tenantId]))), "no owner's name or address in any event");

  // The kill switch, with a letter on its timer.
  await r.settings({ limits: { moneyPencePerMonth: 100000, lettersPerDay: 5 } });
  await r.arrive(offHouse(5));
  assert.equal((await r.letters("and l.status = 'scheduled'")).length, 1);
  await r.s.call("POST", "/v1/kill-switch", { on: true });
  r.s.clock.advance(HOUR);
  await r.tick();
  assert.equal(r.post.posted.length, 12);
  assert.deepEqual((await r.letters("and p.address = '205 Fixture Auto Row'")).map((l) => [l.status, l.pdf]), [["draft", null]]);
  // Stopped: a house that arrives has no title bought for it.
  await r.arrive(offHouse(6));
  assert.equal(r.title.bought.length, 3);
});

// ---- the emails that tell the client something ----

test("notices: a count and a link, never a detail; one per import, one per thing that has waited, a roll-up the day after, the Friday summary; each can be switched off; each goes once", async () => {
  const r = await room();
  const notices = () => db.rows("select kind, outcome from property_notices where tenant_id = $1 order by created_at, kind", [r.client.tenantId]);
  // The texts are fixed. Nothing but whole numbers and the room's own address goes into them.
  assert.deepEqual(noticeText("new_houses", { n: 1 }, "https://house.example.test/house/property"), {
    subject: "New houses in your room",
    text: "1 new house has been added to your room.\n\nSee them: https://house.example.test/house/property\n\nTo stop these emails, open Settings in your room: https://house.example.test/house/property/settings",
  });
  assert.match(noticeText("waiting", { n: 2, hours: 4 }, "U").text, /^2 emails or letters have waited more than 4 hours for your yes\. Nothing goes until you say so\./);
  assert.match(noticeText("auto_rollup", { n: 3, letters: 1 }, "U").text, /^Yesterday, 3 emails to estate agents and 1 letter went without asking, as you set\./);
  assert.match(noticeText("weekly", { n: 1 }, "U").text, /^Your weekly summary is ready\.\n\nRead it: U\/summary/);

  // New houses: one email for the import, with how many. The first import (the fixture list, in room()) told them of 18.
  assert.deepEqual(r.notifier.sent.map((n) => [n.to, n.subject, n.text.split("\n")[0]]), [["client@fixture-client.example.test", "New houses in your room", "18 new houses have been added to your room."]]);
  await r.arrive(onHouse(1), offHouse(1));
  assert.equal(r.notifier.sent.at(-1).text.split("\n")[0], "2 new houses have been added to your room.");
  await r.arrive();
  assert.equal(r.notifier.sent.length, 2, "an import that adds nothing tells them nothing");
  for (const n of r.notifier.sent) assert.ok(!/Fixture (Auto|Alder)|ZZ\d|£|\d{3},\d{3}|fixture-agents/.test(n.text + n.subject), "no address, postcode, figure or agent in a notice");

  // Something has waited for a yes for more than the set time (4 hours): one email, once.
  const house = (await r.s.call("GET", "/v1/property/houses")).body.houses.find((h) => h.market === "on");
  await r.s.call("POST", `/v1/property/houses/${house.id}/messages`, { kind: "enquire", to: { name: "Fixture Agents", email: "sales@fixture-agents.example.test" } });
  r.s.clock.advance(3 * HOUR);
  await r.tick();
  assert.equal(r.notifier.sent.length, 2, "not yet");
  r.s.clock.advance(2 * HOUR);
  await r.tick();
  await r.tick();
  assert.deepEqual([r.notifier.sent.length, r.notifier.sent.at(-1).subject], [3, "Something is waiting for your yes"]);

  // What went without asking: told once, the day after.
  await r.enquiriesOn(5);
  await r.arrive(onHouse(2), onHouse(3));
  r.s.clock.advance(31 * MIN);
  await r.tick();
  assert.equal(r.mailbox.sent.length, 2);
  const before = r.notifier.sent.length;
  await r.tick();
  assert.equal(r.notifier.sent.filter((n) => /without asking/.test(n.subject)).length, 0, "not on the day itself");
  r.s.clock.advance(24 * HOUR);
  await r.tick();
  await r.tick();
  const rollups = r.notifier.sent.filter((n) => n.subject === "What was sent without asking yesterday");
  assert.deepEqual(rollups.map((n) => n.text.split("\n")[0]), ["Yesterday, 2 emails to estate agents went without asking, as you set."]);
  assert.ok(r.notifier.sent.length >= before + 1);

  // The Friday summary, when the schedule writes it (not when a person asks for one).
  const asked = r.notifier.sent.length;
  assert.equal((await r.s.runtime.runScheduled(r.client.room)).status, 202);
  assert.deepEqual([r.notifier.sent.length, r.notifier.sent.at(-1).subject], [asked + 1, "Your weekly summary is ready"]);
  assert.equal((await r.s.call("POST", `/v1/rooms/${r.client.room}/run`, {}, { as: "owner" })).status, 202);
  assert.equal(r.notifier.sent.length, asked + 1);
  assert.deepEqual([...new Set((await notices()).map((n) => `${n.kind}:${n.outcome}`))].sort(), ["auto_rollup:sent", "new_houses:sent", "waiting:sent", "weekly:sent"]);

  // Each can be switched off: written down as switched off, and nothing is sent.
  const off = await room();
  assert.equal((await off.settings({ notify: { newHouses: false, waiting: false, autoSends: false, weekly: false } })).status, 200);
  const sentBefore = off.notifier.sent.length;
  await off.arrive(onHouse(1));
  const h2 = (await off.s.call("GET", "/v1/property/houses")).body.houses.find((h) => h.market === "on");
  await off.s.call("POST", `/v1/property/houses/${h2.id}/messages`, { kind: "enquire", to: { name: "Fixture Agents", email: "sales@fixture-agents.example.test" } });
  off.s.clock.advance(6 * HOUR);
  await off.tick();
  await off.s.runtime.runScheduled(off.client.room);
  assert.equal(off.notifier.sent.length, sentBefore);
  assert.deepEqual((await db.rows("select kind, outcome from property_notices where tenant_id = $1 and outcome = 'switched_off' order by kind", [off.client.tenantId])).map((n) => n.kind), ["new_houses", "waiting", "weekly"]);
  // The waiting time is theirs to set, and turning a notice back on does not send what was missed.
  await off.settings({ notify: { waiting: true, waitingHours: 1 } });
  await off.tick();
  assert.equal(off.notifier.sent.length, sentBefore);

  // No sender set up: nothing is sent and that is written down. A sender that fails: written down, and not tried again.
  const none = await room({ notifier: null });
  assert.deepEqual((await db.rows("select kind, outcome from property_notices where tenant_id = $1", [none.client.tenantId])).map((n) => [n.kind, n.outcome]), [["new_houses", "no_sender"]]);
  const failing = createStubNotifier({ failWith: "fixture failure" });
  const bad = await room({ notifier: failing });
  await bad.arrive();
  assert.deepEqual((await db.rows("select kind, outcome from property_notices where tenant_id = $1", [bad.client.tenantId])).map((n) => [n.kind, n.outcome]), [["new_houses", "failed"]]);
  // A standby tells nobody anything.
  // In dry run the notices still go: they send nothing to anyone but the client.
  const dry = await room({ mode: "dry_run" });
  assert.equal(dry.notifier.sent.length, 1);
});

test("the notice sender: one request to the mail service, never made in a test; and its settings", async () => {
  const calls = [];
  const notifier = createResendNotifier({ apiKey: "fixture-key-not-a-secret", from: "Fixture House <house@fixture-operator.example.test>", fetchImpl: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; } });
  await notifier.send({ to: "client@fixture-client.example.test", subject: "S", text: "T" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.resend.com/emails");
  assert.deepEqual([calls[0].init.method, calls[0].init.headers.authorization], ["POST", "Bearer fixture-key-not-a-secret"]);
  assert.deepEqual(JSON.parse(calls[0].init.body), { from: "Fixture House <house@fixture-operator.example.test>", to: ["client@fixture-client.example.test"], subject: "S", text: "T" });
  // A refusal says the status and nothing the service sent back.
  const refusing = createResendNotifier({ apiKey: "k", from: "f", fetchImpl: async () => ({ ok: false, status: 422, text: async () => "client@fixture-client.example.test is not allowed" }) });
  await assert.rejects(refusing.send({ to: "client@fixture-client.example.test", subject: "S", text: "T" }), (err) => err.message === "the mail service answered 422");
  assert.deepEqual([notifierFromEnv({}).notifier, notifierFromEnv({ NOTIFY_RESEND_API_KEY: "k" }).notifier, typeof notifierFromEnv({ NOTIFY_RESEND_API_KEY: "k", NOTIFY_FROM_EMAIL: "f" }).notifier?.send], [null, null, "function"]);
  assert.match(notifierFromEnv({}).why, /NOTIFY_RESEND_API_KEY and NOTIFY_FROM_EMAIL/);
  const D = "https://www.example.test/house/property";
  assert.deepEqual([houseUrlFromEnv({}, D), houseUrlFromEnv({ WH_HOUSE_URL: "https://house.example.test/house/property/" }, D), houseUrlFromEnv({ WH_HOUSE_URL: "http://127.0.0.1:3000/house/property" }, D)],
    [D, "https://house.example.test/house/property", "http://127.0.0.1:3000/house/property"]);
  for (const wrong of ["http://house.example.test/x", "house.example.test", "https://house.example.test/x?y=1", "javascript:alert(1)"]) assert.equal(houseUrlFromEnv({ WH_HOUSE_URL: wrong }, D), null, wrong);
});
