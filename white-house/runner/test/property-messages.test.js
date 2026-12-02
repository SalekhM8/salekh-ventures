// Emails to estate agents from the client's own mailbox, and dry run. A real Postgres; the mailbox is a fake in memory.
// Every name, address and figure here is a TEST FIXTURE. No house, agent or person here is real.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { openClientDb, stubMailbox } from "./property-helpers.js";
import { MailboxUnreachableError } from "../dist/control/connectors/mailbox.js";
import { createDryRunConnector } from "../dist/control/connectors/dry.js";
import { lintAgentEmail, offerWarnings } from "../dist/property/messages.js";
import { emailTemplate, withOfferFigure } from "../dist/property/templates.js";

const db = openClientDb("messages");
before(() => db.setup());
after(() => db.close());

const AGENT = { name: "Fixture Agents", email: "sales@fixture-agents.example.test" };
const DRY_NOTE = "Dry run: this would have been sent from your mailbox. Nothing was sent.";
const FACTS = { address: "1 Fixture Alder Row", postcode: "ZZ1 1ZZ", agentName: null, clientName: "Fixture Client", offerAmount: null };

/** A client with the fixture houses, and shorthands for the routes. */
async function room(opts = {}) {
  const client = opts.client ?? (await db.newClient());
  const s = await db.serve(client, opts);
  const houses = opts.client ? { on: (await s.call("GET", "/v1/property/houses")).body.houses.filter((x) => x.market === "on"), off: [] } : await db.withHouses(s);
  const draft = (house, body, o) => s.call("POST", `/v1/property/houses/${house.id}/messages`, body, o);
  const edit = (id, body, o) => s.call("POST", `/v1/property/messages/${id}`, body, o);
  const decide = (m, decision = "send", o) => s.call("POST", `/v1/property/messages/${m.id}/decision`, { decision, ...(decision === "send" ? { payloadHash: m.payloadHash } : {}) }, o);
  const row = async (id) => (await db.rows("select * from property_messages where property_message_id = $1", [id]))[0];
  const approvals = () => db.rows("select approval_id, status, consumed_at, void_reason, decided_by from approvals a where tenant_id = $1 order by created_at, (select min(seq) from events e where e.approval_id = a.approval_id)", [client.tenantId]);
  const actions = () => db.rows("select status, verified, action_type from actions where tenant_id = $1 order by created_at", [client.tenantId]);
  return { client, s, ...houses, draft, edit, decide, row, approvals, actions };
}

// ---- the code checks ----

test("the templates and the code checks: a recipient, nothing left in brackets, and for an offer its figure and the words 'subject to contract'", () => {
  const enquiry = emailTemplate("enquire", FACTS);
  assert.deepEqual(lintAgentEmail({ kind: "enquire", ...enquiry, offer_amount: null }, AGENT.email), []);
  assert.match(enquiry.body, /^Hello,\n\nI am interested in 1 Fixture Alder Row, ZZ1 1ZZ/);
  assert.match(enquiry.body, /Kind regards,\nFixture Client$/);
  assert.match(emailTemplate("enquire", { ...FACTS, agentName: "Fixture Agents" }).body, /^Hello Fixture Agents,/);
  const has = (draft, to, pattern) => assert.ok(lintAgentEmail(draft, to).some((p) => pattern.test(p)), JSON.stringify(lintAgentEmail(draft, to)));
  has({ kind: "enquire", ...enquiry, offer_amount: null }, null, /no recipient/);
  has({ kind: "enquire", ...enquiry, offer_amount: null }, "not-an-address", /not a valid email address/);
  has({ kind: "enquire", subject: "", body: enquiry.body, offer_amount: null }, AGENT.email, /subject is empty/);
  has({ kind: "enquire", subject: "A\nB", body: enquiry.body, offer_amount: null }, AGENT.email, /line break/);
  has({ kind: "enquire", subject: "S", body: "", offer_amount: null }, AGENT.email, /message is empty/);
  has({ kind: "enquire", subject: "S", body: `${enquiry.body}\nI could pay £170,000.`, offer_amount: null }, AGENT.email, /must not contain a price/);
  // A viewing request starts with a part only the client can fill in.
  const viewing = emailTemplate("viewing", FACTS);
  has({ kind: "viewing", ...viewing, offer_amount: null }, AGENT.email, /square brackets/);
  assert.deepEqual(lintAgentEmail({ kind: "viewing", subject: viewing.subject, body: viewing.body.replace(/\[[^\]]+\]/, "Any weekday after four."), offer_amount: null }, AGENT.email), []);

  // An offer.
  const blank = emailTemplate("offer", FACTS);
  has({ kind: "offer", ...blank, offer_amount: null }, AGENT.email, /no figure/);
  const offer = emailTemplate("offer", { ...FACTS, offerAmount: 172500 });
  assert.match(offer.subject, /subject to contract/);
  assert.match(offer.body, /I would like to offer £172,500 for 1 Fixture Alder Row, ZZ1 1ZZ, subject to contract\./);
  const filled = { kind: "offer", subject: offer.subject, body: offer.body.replace(/\n\n\[[^\]]+\]/, ""), offer_amount: 172500 };
  assert.deepEqual(lintAgentEmail(filled, AGENT.email), []);
  has({ kind: "offer", ...offer, offer_amount: 172500 }, AGENT.email, /square brackets/);
  has({ ...filled, body: filled.body.replace(/, subject to contract/i, "") }, AGENT.email, /must say "subject to contract"/);
  assert.deepEqual(lintAgentEmail({ ...filled, body: filled.body.replace("subject to contract", "Subject To Contract") }, AGENT.email), [], "however it is capitalised");
  has({ ...filled, offer_amount: 170000 }, AGENT.email, /does not state the offer of £170,000/);
  has({ ...filled, body: `${filled.body}\nI could go to £180,000.` }, AGENT.email, /another money figure/);
  has({ ...filled, body: filled.body.replace("£172,500", "£172.5k") }, AGENT.email, /in full/);
  assert.deepEqual(lintAgentEmail({ ...filled, body: filled.body.replace("£172,500", "£172500") }, AGENT.email), []);
  // Changing the figure changes it in the wording too.
  assert.match(withOfferFigure(blank.body, null, 150000), /offer £150,000 for/);
  assert.match(withOfferFigure(offer.body, 172500, 160000), /offer £160,000 for/);
  // Warned, not stopped: above the most the sheet says to pay, and above the asking price.
  const sheet = { best: "Refurbish and sell", plays: [{ name: "Refurbish and sell", max_price: 193000 }] };
  assert.deepEqual(offerWarnings({ kind: "offer", offer_amount: 190000 }, sheet, 180000), ["this offer (£190,000) is above the asking price (£180,000)"]);
  assert.deepEqual(offerWarnings({ kind: "offer", offer_amount: 195000 }, sheet, 200000), ["this offer (£195,000) is above the most the sheet says to pay (£193,000)"]);
  assert.deepEqual(offerWarnings({ kind: "offer", offer_amount: 170000 }, sheet, 180000), []);
  assert.deepEqual(offerWarnings({ kind: "enquire", offer_amount: null }, sheet, 180000), []);
});

// ---- drafting, the recipient, the yes ----

test("a draft with no recipient cannot wait for a yes; the address is typed by a person, kept on the house, and then it waits", async () => {
  const r = await room();
  const house = r.on[0];
  const made = await r.draft(house, { kind: "enquire" });
  assert.equal(made.status, 200);
  assert.deepEqual([made.body.message.status, made.body.message.to, made.body.message.payloadHash, made.body.held], ["draft", null, null, "no_recipient"]);
  assert.ok(made.body.message.problems.some((p) => /no recipient/.test(p)));
  assert.deepEqual(await r.approvals(), [], "nothing was put to anyone");
  const noHash = await r.s.call("POST", `/v1/property/messages/${made.body.message.id}/decision`, { decision: "send", payloadHash: "0".repeat(64) });
  assert.deepEqual([noHash.status, noHash.body], [409, { reason: "no_recipient" }]);

  assert.equal((await r.edit(made.body.message.id, { to: { email: "not an address" } })).status, 422);
  const given = await r.edit(made.body.message.id, { to: AGENT });
  assert.deepEqual([given.body.message.status, given.body.message.to, given.body.held], ["waiting_for_you", AGENT, null]);
  assert.match(given.body.message.payloadHash, /^[0-9a-f]{64}$/);
  // What a person typed is kept on the house, marked as typed, and fills the next draft for it.
  assert.deepEqual((await r.s.call("GET", `/v1/property/houses/${house.id}`)).body.house.agent, { ...AGENT, source: "typed" });
  const viewing = await r.draft(house, { kind: "viewing" });
  assert.deepEqual([viewing.body.message.to, viewing.body.message.status, viewing.body.held], [AGENT, "draft", "fails_checks"], "the viewing request still has its part in brackets");
  // The house snapshot says only that something waits.
  const snapshot = (await r.s.call("GET", "/v1/house")).body;
  assert.deepEqual([snapshot.rooms[0].state, snapshot.rooms[0].proposal.actionType, snapshot.rooms[0].proposal.reason], ["waiting", "property.send_agent_email", "Email to an estate agent"]);
  assert.ok(!/fixture-agents|Fixture Agents|Alder/.test(JSON.stringify(snapshot)));
  const events = JSON.stringify(await db.rows("select summary, payload from events where tenant_id = $1", [r.client.tenantId]));
  assert.ok(!/fixture-agents|Fixture Agents|Alder|I am interested/.test(events), "no address, name or wording in any event");
  // One open email of a kind per house: a new draft sets the old one aside and withdraws its wait.
  const again = await r.draft(house, { kind: "enquire" });
  assert.equal(again.body.message.status, "waiting_for_you");
  assert.deepEqual([(await r.row(made.body.message.id)).status, (await r.row(made.body.message.id)).not_sent_reason], ["not_sent", "replaced_by_a_newer_draft"]);
  assert.deepEqual((await r.approvals()).map((a) => [a.status, a.void_reason]), [["voided", "replaced"], ["pending", null]]);
  // Not for a house that is not on the market, a house that does not exist, or a kind that does not exist.
  assert.deepEqual((await r.draft(r.off[0], { kind: "enquire" })).body, { reason: "not_on_the_market" });
  assert.equal((await r.draft({ id: randomUUID() }, { kind: "enquire" })).status, 404);
  assert.equal((await r.draft(house, { kind: "sms" })).status, 422);
});

test("an edit voids the yes or the wait for one; a yes for other words is refused; a payload changed behind the approval is void", async () => {
  const r = await room();
  const first = (await r.draft(r.on[0], { kind: "enquire", to: AGENT })).body.message;
  assert.equal(first.status, "waiting_for_you");
  const edited = (await r.edit(first.id, { body: `${first.body}\n\nP.S. I can view at short notice.` })).body.message;
  assert.equal(edited.status, "waiting_for_you");
  assert.notEqual(edited.payloadHash, first.payloadHash);
  assert.deepEqual((await r.approvals()).map((a) => [a.status, a.void_reason]), [["voided", "payload_changed"], ["pending", null]]);
  // A yes carrying the hash of the old words does nothing.
  const stale = await r.decide(first);
  assert.deepEqual([stale.status, stale.body], [409, { reason: "payload_mismatch" }]);
  assert.equal((await r.row(first.id)).status, "waiting");
  // Changing only who it goes to voids it too.
  const moved = (await r.edit(first.id, { to: { email: "other@fixture-agents.example.test" } })).body.message;
  assert.notEqual(moved.payloadHash, edited.payloadHash);
  // An edit that changes nothing changes nothing.
  const same = (await r.edit(first.id, { body: moved.body })).body.message;
  assert.equal(same.payloadHash, moved.payloadHash);
  assert.equal((await r.approvals()).length, 3);
  // The stored payload tampered with after it was shown: the yes is refused and the approval is void.
  const second = (await r.draft(r.on[1], { kind: "enquire", to: AGENT })).body.message;
  const approval = (await r.row(second.id)).approval_id;
  await db.rows(`update approvals set payload = jsonb_set(payload, '{to}', '"someone-else@fixture-elsewhere.example.test"') where approval_id = $1`, [approval]);
  const tampered = await r.decide(second);
  assert.deepEqual([tampered.status, tampered.body], [409, { reason: "payload_changed" }]);
  assert.equal((await db.rows("select status from approvals where approval_id = $1", [approval]))[0].status, "voided");
  assert.equal((await r.row(second.id)).status, "draft", "it is a draft again, and nothing went");
  assert.deepEqual(await r.actions(), []);
});

test("an offer: the figure is typed by the client and nobody else, it must be in the words with 'subject to contract', and above the sheet's top price it warns", async () => {
  const r = await room();
  const house = r.on[0]; // fixture: asking £180,000, the sheet says pay at most £193,000
  const blank = (await r.draft(house, { kind: "offer", to: AGENT })).body;
  assert.deepEqual([blank.message.status, blank.message.offerAmount, blank.held], ["draft", null, "fails_checks"]);
  assert.match(blank.message.body, /offer £\[the amount you are offering\] for/);
  // The owner may prepare a draft, but the figure is the client's alone.
  const byOwner = await r.edit(blank.message.id, { offerAmount: 150000 }, { as: "owner" });
  assert.deepEqual([byOwner.status, byOwner.body], [403, { reason: "only_the_client_sets_an_offer" }]);
  assert.deepEqual((await r.draft(r.on[1], { kind: "offer", offerAmount: 150000 }, { as: "owner" })).body, { reason: "only_the_client_sets_an_offer" });
  for (const wrong of [0, -5, 150000.5, "150000", 1e12]) assert.equal((await r.edit(blank.message.id, { offerAmount: wrong })).status, 422, String(wrong));
  assert.equal((await r.draft(r.on[2], { kind: "enquire", offerAmount: 150000 })).status, 422, "only an offer has a figure");

  const figured = (await r.edit(blank.message.id, { offerAmount: 172500 })).body;
  assert.match(figured.message.body, /offer £172,500 for 1 Fixture Alder Row, ZZ1 1ZZ, subject to contract\./);
  assert.deepEqual([figured.message.status, figured.held], ["draft", "fails_checks"], "the line about the buyer's position is still in brackets");
  const body = figured.message.body.replace(/\n\n\[[^\]]+\]/, "");
  const ready = (await r.edit(blank.message.id, { body })).body.message;
  assert.deepEqual([ready.status, ready.offerAmount, ready.problems, ready.warnings], ["waiting_for_you", 172500, [], []]);
  assert.equal((await r.row(ready.id)).offer_set_by, r.client.clientId);
  // Without the words, it cannot wait.
  const bare = (await r.edit(ready.id, { body: body.replace(", subject to contract", "") })).body;
  assert.deepEqual([bare.message.status, bare.held], ["draft", "fails_checks"]);
  assert.ok(bare.message.problems.some((p) => /subject to contract/.test(p)));
  // Above the most the sheet says to pay: shown as a warning, and it still waits for the client's own yes.
  const high = (await r.edit(ready.id, { body, offerAmount: 195000 })).body.message;
  assert.deepEqual([high.status, high.warnings], ["waiting_for_you", ["this offer (£195,000) is above the asking price (£180,000)", "this offer (£195,000) is above the most the sheet says to pay (£193,000)"]]);
  assert.match(high.body, /offer £195,000 for/);
  // The figure is part of what is approved: changing it voids the wait.
  const lower = (await r.edit(ready.id, { offerAmount: 170000 })).body.message;
  assert.notEqual(lower.payloadHash, high.payloadHash);
  const done = await r.decide(lower);
  assert.deepEqual(done.body, { status: "approved_not_sent", reason: "dry_run", note: DRY_NOTE });
  const stored = (await db.rows("select payload from approvals where approval_id = $1", [(await r.row(ready.id)).approval_id]))[0].payload;
  assert.deepEqual([stored.kind, stored.offer_amount, stored.to], ["offer", 170000, AGENT.email]);
});

test("who may say yes: the client. The owner of the client's tenant cannot, by the card or by the approvals route", async () => {
  const r = await room();
  const m = (await r.draft(r.on[0], { kind: "enquire", to: AGENT }, { as: "owner" })).body.message; // the owner may prepare it
  assert.equal(m.status, "waiting_for_you");
  const byOwner = await r.decide(m, "send", { as: "owner" });
  assert.deepEqual([byOwner.status, byOwner.body], [409, { reason: "wrong_account" }]);
  assert.deepEqual((await r.decide(m, "dont_send", { as: "owner" })).body, { reason: "wrong_account" });
  const approval = (await r.row(m.id)).approval_id;
  const byRoute = await r.s.call("POST", `/v1/approvals/${approval}`, { decision: "approve", payloadHash: m.payloadHash }, { as: "owner" });
  assert.deepEqual(byRoute.body, { status: "refused", reason: "wrong_account" });
  assert.deepEqual((await r.approvals()).map((a) => a.status), ["pending"]);
  assert.equal((await r.row(m.id)).status, "waiting");
  // The client, through the approvals route: the same code as the card's button.
  const ok = await r.s.call("POST", `/v1/approvals/${approval}`, { decision: "approve", payloadHash: m.payloadHash });
  assert.deepEqual(ok.body, { status: "approved", reason: "dry_run" });
  assert.deepEqual((await r.approvals()).map((a) => [a.status, a.decided_by, a.consumed_at !== null]), [["approved", r.client.clientId, true]]);
  assert.equal((await r.row(m.id)).status, "approved_not_sent");
  // "Don't send" from the client.
  const other = (await r.draft(r.on[1], { kind: "enquire", to: AGENT })).body.message;
  assert.deepEqual((await r.decide(other, "dont_send")).body, { status: "not_sent", reason: "you_said_do_not_send" });
  assert.deepEqual((await r.decide(other)).body, { reason: "you_said_do_not_send" });
});

test("never to a suppressed address or domain, never for a house the client passed on: checked when drafting and again before anything is put to wait", async () => {
  const r = await room();
  const suppress = (body, o) => r.s.call("POST", "/v1/property/suppressions", body, o);
  assert.equal((await suppress({ kind: "email", value: "nope", reason: "Fixture reason" })).status, 422);
  assert.equal((await suppress({ kind: "email", value: AGENT.email })).status, 422, "a reason is needed");
  assert.deepEqual((await suppress({ kind: "email", value: "Sales@Fixture-Agents.example.test", reason: "Asked not to be emailed" })).body, { ok: true, added: true });
  assert.deepEqual((await suppress({ kind: "email", value: AGENT.email, reason: "again" })).body, { ok: true, added: false });
  const held = (await r.draft(r.on[0], { kind: "enquire", to: AGENT })).body;
  assert.deepEqual([held.message.status, held.held], ["draft", "suppressed"]);
  assert.deepEqual((await r.decide({ id: held.message.id, payloadHash: held.message.payloadHash })).body, { reason: "suppressed" });
  // A whole firm.
  await suppress({ kind: "domain", value: "fixture-lettings.example.test", reason: "Asked not to be emailed" }, { as: "owner" });
  assert.equal((await r.draft(r.on[1], { kind: "enquire", to: { email: "office@fixture-lettings.example.test" } })).body.held, "suppressed");
  // A suppression is permanent: there is no route that removes one.
  assert.equal((await r.s.call("POST", "/v1/property/suppressions/remove", { kind: "email", value: AGENT.email })).status, 404);

  // Pass on a house with something waiting: it is set aside, its wait withdrawn, and nothing new can be drafted for it.
  const waiting = (await r.draft(r.on[2], { kind: "enquire", to: { email: "desk@fixture-homes.example.test" } })).body.message;
  assert.equal(waiting.status, "waiting_for_you");
  await r.s.call("POST", `/v1/property/houses/${r.on[2].id}/decision`, { decision: "pass", reason: "Fixture reason" });
  assert.deepEqual([(await r.row(waiting.id)).status, (await r.row(waiting.id)).not_sent_reason], ["not_sent", "house_passed"]);
  assert.equal((await db.rows("select status from approvals where approval_id = $1", [(await r.row(waiting.id)).approval_id]))[0].status, "voided");
  assert.deepEqual((await r.draft(r.on[2], { kind: "viewing" })).body, { reason: "house_passed" });
  // Interested again, and it may be drafted again.
  r.s.clock.advance(1000);
  await r.s.call("POST", `/v1/property/houses/${r.on[2].id}/decision`, { decision: "interested" });
  assert.equal((await r.draft(r.on[2], { kind: "enquire" })).status, 200);
});

// ---- dry run ----

test("dry run is the default: a yes is recorded, nothing is sent, the mailbox is never touched, and no real connector exists", async () => {
  const mailbox = stubMailbox({ untouchable: true });
  const r = await room({ mailbox }); // handed a mailbox, in dry run: the runtime must not keep it
  const m = (await r.draft(r.on[0], { kind: "enquire", to: AGENT })).body.message;
  const done = await r.decide(m);
  assert.deepEqual([done.status, done.body], [200, { status: "approved_not_sent", reason: "dry_run", note: DRY_NOTE }]);
  const stored = await r.row(m.id);
  assert.deepEqual([stored.status, stored.approved_mode, stored.not_sent_reason, stored.message_id, stored.sent_at], ["approved_not_sent", "dry_run", "dry_run", null, null]);
  // The yes is on record as the client's, and is used up: it can never be carried out.
  const [approval] = await r.approvals();
  assert.deepEqual([approval.status, approval.decided_by, approval.consumed_at !== null], ["approved", r.client.clientId, true]);
  const again = await r.s.runtime.gateway.executeApproval({ tenantId: r.client.tenantId, approvalId: approval.approval_id });
  assert.deepEqual([again.outcome, again.reason], ["refused", "already_used"]);
  assert.deepEqual(await r.actions(), [], "nothing was carried out, so there is no action row");
  assert.deepEqual(mailbox.touched, [], "the mailbox was never touched");
  // Reading it back says so, in words.
  const view = (await r.s.call("GET", `/v1/property/houses/${r.on[0].id}`)).body;
  assert.deepEqual([view.messages[0].status, view.messages[0].reason, view.messages[0].note], ["approved_not_sent", "dry_run", DRY_NOTE]);
  const list = (await r.s.call("GET", "/v1/property/houses")).body;
  assert.deepEqual([list.mode, list.mailbox], ["dry_run", { connected: false, address: null }]);
  // Pressing Send again in dry run changes nothing.
  assert.deepEqual((await r.decide(view.messages[0])).body, { status: "approved_not_sent", reason: "dry_run", note: DRY_NOTE });
  assert.equal((await r.approvals()).length, 1);
  assert.match(JSON.stringify(await db.rows("select summary from events where tenant_id = $1", [r.client.tenantId])), /A yes was recorded in dry run: nothing was sent/);

  // The connector an action has in dry run holds nothing and refuses: even if something reached it, nothing could leave.
  const dry = createDryRunConnector("the client's mailbox");
  await assert.rejects(dry.execute({}), (err) => err.code === "dry_run");
  assert.deepEqual([dry.dryRun, dry.calls, Object.keys(dry).sort()], [true, 1, ["calls", "dryRun", "execute"]]);
});

test("switching to live never sends something approved earlier: the yes given in dry run is spent, and only a new yes sends", async () => {
  const dry = await room();
  const m = (await dry.draft(dry.on[0], { kind: "enquire", to: AGENT })).body.message;
  await dry.decide(m);
  // A second one whose yes was recorded but the dry run was cut off before it was closed (the process died in between).
  const cut = (await dry.draft(dry.on[1], { kind: "enquire", to: AGENT })).body.message;
  const cutApproval = (await dry.row(cut.id)).approval_id;
  await db.rows("update property_messages set approved_mode = 'dry_run' where property_message_id = $1", [cut.id]);
  await db.rows("update approvals set status = 'approved', decided_by = $2, decided_at = now(), approved_payload_hash = payload_hash, channel = 'app' where approval_id = $1", [cutApproval, dry.client.clientId]);
  await dry.s.close();

  // The same client, the same database, now live, with a mailbox.
  const mailbox = stubMailbox();
  const live = await room({ client: dry.client, mode: "live", mailbox });
  const list = (await live.s.call("GET", "/v1/property/houses")).body;
  assert.deepEqual([list.mode, list.mailbox], ["live", { connected: true, address: mailbox.address }]);
  const [first, second] = await live.approvals();
  // Every way of carrying out the old yes:
  assert.deepEqual((await live.s.runtime.gateway.executeApproval({ tenantId: live.client.tenantId, approvalId: first.approval_id })).reason, "already_used");
  assert.deepEqual((await live.s.call("POST", `/v1/approvals/${first.approval_id}`, { decision: "approve", payloadHash: m.payloadHash })).body.status, "refused");
  await live.s.call("GET", `/v1/property/houses/${live.on[0].id}`);
  assert.equal((await live.row(m.id)).status, "approved_not_sent");
  // The one that was cut off: asking again for it to be sent closes it as the dry run it was. Nothing goes.
  const closed = await live.decide(cut);
  assert.deepEqual(closed.body, { status: "approved_not_sent", reason: "dry_run", note: DRY_NOTE });
  assert.deepEqual((await live.s.runtime.gateway.executeApproval({ tenantId: live.client.tenantId, approvalId: second.approval_id })).reason, "already_used");
  assert.deepEqual(mailbox.sent, [], "nothing approved in dry run was sent after the switch");
  assert.deepEqual(await live.actions(), []);

  // Only a new yes, given now, sends it: a new approval, in the client's name.
  const sent = await live.decide(m);
  assert.deepEqual(sent.body, { status: "sent" });
  assert.deepEqual(mailbox.sent.map((x) => [x.to, x.subject]), [[AGENT.email, m.subject]]);
  assert.equal(mailbox.sent[0].text, m.body, "exactly the words that were shown");
  const row = await live.row(m.id);
  assert.deepEqual([row.status, row.approved_mode, row.from_address, row.message_id !== null], ["sent", "live", mailbox.address, true]);
  assert.deepEqual((await live.approvals()).map((a) => [a.status, a.consumed_at !== null]), [["approved", true], ["approved", true], ["approved", true]]);
  assert.deepEqual(await live.actions(), [{ status: "executed", verified: true, action_type: "property.send_agent_email" }]);
  // Sent is sent: not twice, and it cannot be edited.
  assert.deepEqual((await live.decide(m)).body, { reason: "already_sent" });
  assert.deepEqual((await live.edit(m.id, { body: "Something else" })).body, { reason: "already_sent" });
  assert.equal(mailbox.sent.length, 1);
});

test("live: the cap, the kill switch and a mailbox that cannot be reached hold an approved email back without losing the yes; a failed send is not tried again", async () => {
  const mailbox = stubMailbox();
  const r = await room({ mode: "live", mailbox });
  await db.rows(`insert into config_versions (tenant_id, business_id, kind, key, value, version, changed_by_kind, reason) values ($1, $2, 'cap', 'agent_emails_per_day', '{"limit": 3}', 2, 'system', 'test fixture')`, [r.client.tenantId, r.client.businessId]);
  const make = async (i) => (await r.draft(r.on[i], { kind: "enquire", to: AGENT })).body.message;
  const [a, b, c, d] = [await make(0), await make(1), await make(2), await make(3)];

  // The kill switch: the yes is recorded, nothing goes; lifted, pressing Send again sends it.
  await r.s.call("POST", "/v1/kill-switch", { on: true }, { as: "owner" });
  assert.deepEqual((await r.decide(a)).body, { status: "approved", reason: "kill_switch" });
  assert.equal(mailbox.sent.length, 0);
  assert.equal((await r.draft(r.on[4], { kind: "enquire", to: AGENT })).body.held, "kill_switch", "and nothing new is put to wait while it is set");
  await r.s.call("POST", "/v1/kill-switch", { on: false }, { as: "owner" });
  assert.deepEqual((await r.decide(a)).body, { status: "sent" });

  // The mail server cannot be reached: it certainly did not go. That yes is spent on the try, so it waits for a new one.
  const send = mailbox.send;
  mailbox.send = async () => { throw new MailboxUnreachableError("ETIMEDOUT"); };
  const unreachable = await r.decide(b);
  assert.deepEqual([unreachable.body, (await r.row(b.id)).status, (await r.row(b.id)).message_id], [{ status: "waiting_for_you", reason: "mail_unreachable" }, "waiting", null]);
  // The server was reached and the send failed: it may have gone. Never tried again.
  mailbox.send = async () => { throw Object.assign(new Error("fixture failure"), { networkCode: "ECONNRESET" }); };
  const failed = await r.decide(c);
  assert.deepEqual([failed.body.status, failed.body.reason, (await r.row(c.id)).failure], ["failed", "send_failed:ECONNRESET", "send_failed:ECONNRESET"]);
  mailbox.send = send;
  assert.deepEqual((await r.decide(c)).body, { reason: "already_tried" });
  // Each try used one of the day's three, the failed ones too: a fourth is held by the cap. The yes stands for later.
  const capped = await r.decide(d);
  assert.deepEqual(capped.body, { status: "approved", reason: "cap_exceeded" });
  assert.equal(mailbox.sent.length, 1);
  // Tomorrow there is room again, for a yes that is still good.
  r.s.clock.advance(20 * 60 * 60 * 1000);
  const fresh = (await r.s.call("GET", `/v1/property/houses/${r.on[3].id}`)).body.messages[0];
  assert.deepEqual((await r.decide(fresh)).body, { status: "sent" });
  assert.equal(mailbox.sent.length, 2);
});

test("live with no mailbox connected: approved and waiting, nothing sent", async () => {
  const r = await room({ mode: "live", mailbox: null });
  const m = (await r.draft(r.on[0], { kind: "enquire", to: AGENT })).body.message;
  assert.deepEqual((await r.decide(m)).body, { status: "approved", reason: "no_mailbox" });
  assert.deepEqual(await r.actions(), []);
  assert.deepEqual((await r.s.call("GET", "/v1/property/houses")).body.mailbox, { connected: false, address: null });
});
