// The Property room's three action types at the gateway: a ceiling of rung 2 that config cannot raise, a cap each,
// the kill switch, and one execution per key. The same checks phase 1 made with the dummy action.
// Every name, address and figure here is a TEST FIXTURE. No house, agent or owner here is real.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { control, makeClock, openHarness, rows, seedTenant } from "./helpers.js";
import { agentEmailAction, buyTitleAction, postLetterAction, propertyActions } from "../dist/control/action-types.js";

const h = openHarness();
after(() => h.close());

const DEPARTMENT = "property";
const SHA = "a".repeat(64);
const PAYLOADS = {
  "property.send_agent_email": () => ({ message_id: randomUUID(), property_id: randomUUID(), kind: "enquire", to: "agent@fixture-agents.example.test", subject: "Fixture subject", body: "Fixture body", offer_amount: null }),
  "property.post_letter": () => ({ letter_id: randomUUID(), property_id: randomUUID(), owner_name: "Fixture Owner", owner_address: "1 Fixture Row\nFixtureton\nZZ9 9ZZ", body: "Fixture letter", pdf_sha256: SHA }),
  "property.buy_title": () => ({ property_id: randomUUID(), address: "1 Fixture Row", postcode: "ZZ9 9ZZ", title_number: null, fee_pence: 700 }), // fixture fee, not a real one
};

/** A tenant with a Property room, the three actions at `rung`, a cap each, and connectors that only count. */
async function world({ rung = 2, caps = { agent_emails_per_day: 2, letters_per_day: 2, title_pence_per_day: 1500 } } = {}) {
  const ids = await seedTenant(h);
  await h.admin.query("update businesses set departments = '{property}' where business_id = $1", [ids.businessId]);
  const clock = makeClock();
  const calls = [];
  const counting = (name) => ({ execute: async (call) => (calls.push({ name, call }), { reference: `fixture-${calls.length}`, output: {} }) });
  const registry = control.createActionTypeRegistry([...propertyActions]);
  const gateway = control.createGateway({
    db: h.gatewayDb, actionTypes: registry, now: clock.now,
    connectors: { "property-mail": counting("mail"), "property-post": counting("post"), "property-title": counting("title") },
  });
  const w = { ...ids, clock, calls, gateway, registry, h };
  const set = (kind, key, value) => control.setConfig(h.uiDb, { tenantId: ids.tenantId, businessId: ids.businessId, kind, key, value, memberId: ids.ownerId, reason: "test fixture" });
  await set("budget", DEPARTMENT, { daily_limit_gbp: 1 });
  for (const [key, limit] of Object.entries(caps)) if (limit !== null) await set("cap", key, { limit });
  for (const type of propertyActions) {
    for (let r = 2; r <= rung; r += 1) await control.promoteRung(h.uiDb, registry, { tenantId: ids.tenantId, businessId: ids.businessId, actionType: type.name, memberId: ids.ownerId, reason: "test fixture" });
  }
  return w;
}
const submit = (w, actionType, over = {}) => w.gateway.submit({
  tenantId: w.tenantId, businessId: w.businessId, department: DEPARTMENT, actionType, payload: PAYLOADS[actionType](),
  reason: "test fixture reason", actionKey: `fixture-${randomUUID()}`, ...over,
});
const yes = (w, waiting, memberId = w.approverId) => ({ tenantId: w.tenantId, approvalId: waiting.approvalId, memberId, decision: "approve", payloadHash: waiting.payloadHash, channel: "app" });

test("the three Property actions: a ceiling of rung 2, a cap each, private, and not undoable", () => {
  assert.deepEqual(propertyActions.map((t) => t.name), ["property.send_agent_email", "property.post_letter", "property.buy_title"]);
  assert.deepEqual(propertyActions.map((t) => [t.maxRung, t.cap.key, t.cap.window, t.undoable, t.connector, t.privatePayload]), [
    [2, "agent_emails_per_day", "day", false, "property-mail", true],
    [2, "letters_per_day", "day", false, "property-post", true],
    [2, "title_pence_per_day", "day", false, "property-title", true],
  ]);
  assert.equal(agentEmailAction.cap.units(PAYLOADS["property.send_agent_email"]()), 1);
  assert.equal(postLetterAction.cap.units(PAYLOADS["property.post_letter"]()), 1);
  assert.equal(buyTitleAction.cap.units(PAYLOADS["property.buy_title"]()), 700, "a title is counted in pence");
  // a letter's payload has nowhere to put an email address or a telephone number
  assert.equal(postLetterAction.payload.safeParse({ ...PAYLOADS["property.post_letter"](), owner_email: "owner@fixture.example.test" }).success, false);
  assert.equal(postLetterAction.payload.safeParse({ ...PAYLOADS["property.post_letter"](), owner_phone: "07000 000000" }).success, false);
  // an offer's payload carries its figure
  assert.equal(agentEmailAction.payload.safeParse({ ...PAYLOADS["property.send_agent_email"](), kind: "offer", offer_amount: null }).success, false);
  assert.equal(agentEmailAction.payload.safeParse({ ...PAYLOADS["property.send_agent_email"](), kind: "offer", offer_amount: 150000 }).success, true);
  assert.equal(agentEmailAction.payload.safeParse({ ...PAYLOADS["property.send_agent_email"](), kind: "enquire", offer_amount: 150000 }).success, false);
});

test("promotion past rung 2 is refused for each, and a rung written past the ceiling is still held at 2", async () => {
  const w = await world({ rung: 2 });
  for (const type of propertyActions) {
    await assert.rejects(
      control.promoteRung(h.uiDb, w.registry, { tenantId: w.tenantId, businessId: w.businessId, actionType: type.name, memberId: w.ownerId, reason: "test fixture" }),
      (err) => err.code === "hard_ceiling", type.name);
    // Config that somehow says rung 4 (written here as the database's owner) changes nothing: every one still waits for a yes.
    await h.admin.query(
      `insert into config_versions (tenant_id, business_id, kind, key, value, version, changed_by_kind, reason) values ($1, $2, 'rung', $3, '{"rung": 4}', 99, 'system', 'test fixture')`,
      [w.tenantId, w.businessId, type.name]);
    const res = await submit(w, type.name);
    assert.deepEqual([res.outcome, res.rung], ["waiting_approval", 2], type.name);
  }
  assert.equal(w.calls.length, 0, "nothing was carried out without a yes");
});

test("at rung 1 (no rung set) each is a recommendation only", async () => {
  const w = await world({ rung: 1 });
  for (const type of propertyActions) assert.equal((await submit(w, type.name)).outcome, "recommended");
  assert.equal(w.calls.length, 0);
});

test("with a yes each is carried out once: a second yes, and the same key again, do nothing", async () => {
  const w = await world();
  for (const type of propertyActions) {
    const key = `fixture-${randomUUID()}`;
    const waiting = await submit(w, type.name, { actionKey: key });
    const before = w.calls.length;
    const done = await w.gateway.answerApproval(yes(w, waiting));
    assert.equal(done.outcome, "executed", type.name);
    const again = await w.gateway.executeApproval({ tenantId: w.tenantId, approvalId: waiting.approvalId });
    assert.deepEqual([again.outcome, again.reason], ["refused", "already_used"]);
    const dup = await submit(w, type.name, { actionKey: key });
    assert.deepEqual([dup.outcome, dup.reason], ["refused", "duplicate_key"]);
    assert.equal(w.calls.length, before + 1, `${type.name} ran once`);
  }
});

test("the owner of a client's tenant, who may not approve, cannot give the yes; the client can", async () => {
  const w = await world();
  await h.admin.query("update members set may_approve = false where member_id = $1", [w.ownerId]);
  const waiting = await submit(w, "property.send_agent_email");
  const refused = await w.gateway.answerApproval(yes(w, waiting, w.ownerId));
  assert.deepEqual([refused.outcome, refused.reason], ["ignored", "wrong_account"]);
  assert.equal(w.calls.length, 0);
  assert.equal((await w.gateway.answerApproval(yes(w, waiting, w.approverId))).outcome, "executed");
});

test("the cap blocks: emails and letters by count, titles by pence; with no cap set the action is refused", async () => {
  const w = await world();
  for (const name of ["property.send_agent_email", "property.post_letter"]) {
    for (let i = 0; i < 2; i += 1) assert.equal((await w.gateway.answerApproval(yes(w, await submit(w, name)))).outcome, "executed");
    const third = await submit(w, name);
    assert.deepEqual([third.outcome, third.reason], ["refused", "cap_exceeded"], name);
  }
  // 1,500 pence a day (fixture): two titles at 700 fit, a third does not.
  for (let i = 0; i < 2; i += 1) assert.equal((await w.gateway.answerApproval(yes(w, await submit(w, "property.buy_title")))).outcome, "executed");
  const third = await submit(w, "property.buy_title");
  assert.deepEqual([third.outcome, third.reason], ["refused", "cap_exceeded"]);
  // A yes given while there was room does not get round the cap: it is checked again when the yes is carried out.
  const v = await world({ caps: { agent_emails_per_day: 1, letters_per_day: 1, title_pence_per_day: 700 } });
  const [one, two] = [await submit(v, "property.send_agent_email"), await submit(v, "property.send_agent_email")];
  assert.equal((await v.gateway.answerApproval(yes(v, one))).outcome, "executed");
  const held = await v.gateway.answerApproval(yes(v, two));
  assert.deepEqual([held.outcome, held.reason], ["refused", "cap_exceeded"]);
  assert.equal(v.calls.length, 1);

  const none = await world({ caps: { agent_emails_per_day: null, letters_per_day: null, title_pence_per_day: null } });
  for (const type of propertyActions) {
    const res = await submit(none, type.name);
    assert.deepEqual([res.outcome, res.reason], ["refused", "cap_not_configured"], type.name);
  }
});

test("the kill switch stops each, before a yes and after one", async () => {
  const w = await world();
  const waiting = await submit(w, "property.post_letter");
  await control.engageKillSwitch(h.gatewayDb, { tenantId: w.tenantId, businessId: null, memberId: w.ownerId, reason: "test fixture" });
  for (const type of propertyActions) {
    const res = await submit(w, type.name);
    assert.deepEqual([res.outcome, res.reason], ["refused", "kill_switch"], type.name);
  }
  const held = await w.gateway.answerApproval(yes(w, waiting));
  assert.deepEqual([held.outcome, held.reason], ["refused", "kill_switch"]);
  assert.equal(w.calls.length, 0);
});

test("nothing of an email or a letter reaches the event stream: its hash stands in for it", async () => {
  const w = await world();
  const waiting = await submit(w, "property.post_letter");
  await w.gateway.answerApproval(yes(w, waiting));
  const events = await rows(h, "select summary, payload from events where tenant_id = $1", [w.tenantId]);
  const text = JSON.stringify(events);
  assert.ok(!/Fixture Owner|Fixture Row|ZZ9 9ZZ|Fixture letter/.test(text), "no name, address or wording in any event");
});
