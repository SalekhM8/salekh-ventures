// Letters to "The Owner" at a lead's own address, and letters prepared together with one yes. Post only. A real
// Postgres; the post provider is a stub in memory. Every address and name here is a TEST FIXTURE: no house or person is real.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { makeClock } from "./helpers.js";
import { fixtureLead, fixtureLeads, openClientDb } from "./property-helpers.js";
import { createStubPostProvider } from "../dist/control/connectors/post.js";
import { createStubTitleProvider } from "../dist/control/connectors/title.js";

const db = openClientDb("leadletters");
before(() => db.setup());
after(() => db.close());

const WORDING = "FIXTURE PRIVACY WORDING. Not real wording: it stands in for the text the owner and the client will agree.";
const DRY_NOTE = "Dry run: this letter would have been posted. Nothing was posted.";
/** The client's own letter, with nothing left to fill in. */
const TEMPLATE = "Dear {{owner_name}},\n\nI am writing to ask whether you would consider selling {{address}}.\n\nA fixture line about who is writing and how to reach them.";
const CLOSING = "\n\nYours sincerely,\n\nFixture Client";
const sha = (buffer) => createHash("sha256").update(buffer).digest("hex");
const DAY = 24 * 60 * 60 * 1000;

/** A room with 40 leads (every seventh for sale), the client's letter written, and whatever `opts` asks of the runner. */
async function room(opts = {}) {
  const client = await db.newClient();
  const s = await db.serve(client, opts);
  const leads = opts.leads ?? fixtureLeads(40);
  assert.equal((await s.call("POST", "/v1/property/leads/import", { version: "leads-v1", leads, complete: true }, { as: "owner" })).status, 200);
  if (opts.template !== false) assert.equal((await s.call("POST", "/v1/property/templates/letter", { body: TEMPLATE })).status, 200);
  const list = async (query = "") => (await s.call("GET", `/v1/property/leads${query}${query ? "&" : "?"}per=200`)).body.leads;
  const off = await list("?market=off");
  const on = await list("?market=on");
  const draft = (lead, body = { toTheOwner: true }, o) => s.call("POST", `/v1/property/houses/${lead.id}/letters`, body, o);
  const edit = (id, body, o) => s.call("POST", `/v1/property/letters/${id}`, body, o);
  const decide = (l, decision = "send", o) => s.call("POST", `/v1/property/letters/${l.id}/decision`, { decision, ...(decision === "send" ? { payloadHash: l.payloadHash } : {}) }, o);
  const prepare = (n, filter = {}, o) => s.call("POST", "/v1/property/letter-batches", { n, filter }, o);
  const show = async (id, o) => (await s.call("GET", `/v1/property/letter-batches/${id}`, undefined, o)).body.batch;
  const answer = (batch, decision = "send", o, shownHash = batch.shownHash) => s.call("POST", `/v1/property/letter-batches/${batch.id}/decision`, { decision, ...(decision === "send" ? { shownHash } : {}) }, o);
  const letters = () => db.rows("select l.*, p.lead_rank from property_letters l join properties p on p.property_id = l.property_id where l.tenant_id = $1 order by p.lead_rank, l.created_at", [client.tenantId]);
  const approvals = () => db.rows("select approval_id, status, consumed_at, decided_by, action_type from approvals where tenant_id = $1 order by created_at", [client.tenantId]);
  const actions = () => db.rows("select status, action_type from actions where tenant_id = $1 order by created_at", [client.tenantId]);
  const setCap = (limit, version) => db.rows(`insert into config_versions (tenant_id, business_id, kind, key, value, version, changed_by_kind, reason) values ($1, $2, 'cap', 'letters_per_day', $3::jsonb, $4, 'system', 'test fixture')`, [client.tenantId, client.businessId, JSON.stringify({ limit }), version]);
  const wording = () => s.call("POST", "/v1/property/letter-wording", { privacy: WORDING }, { as: "owner" });
  return { client, s, leads, off, on, list, draft, edit, decide, prepare, show, answer, letters, approvals, actions, setCap, wording };
}

test("a letter to The Owner: only for a house that is not for sale, to its own address, with no name held and no title looked up", async () => {
  const title = createStubTitleProvider({ feePence: 700 });
  const r = await room({ title, leads: [...fixtureLeads(14), { ...fixtureLead(30), a: "Fixture Wren Row, ZZ3 3ZZ", pc: "ZZ3 3ZZ", num: "" }] });
  const lead = r.off[0];
  // What it may not be.
  assert.deepEqual((await r.draft(r.on[0])).body, { reason: "on_the_market" });
  assert.equal((await r.draft(lead, { toTheOwner: true, ownerName: "A. Fixture-Owner", ownerAddress: "9 Fixture Quill Row\nZZ9 9ZZ" })).status, 422, "The Owner is instead of a name, never beside one");
  assert.equal((await r.draft(lead, { toTheOwner: true, titleNumber: "ZZ123456" })).status, 422);
  assert.equal((await r.draft(lead, { toTheOwner: "yes" })).status, 422);
  for (const extra of [{ email: "owner@fixture-owner.example.test" }, { phone: "07000 000000" }, { ownerEmail: "x@fixture.example.test" }]) assert.equal((await r.draft(lead, { toTheOwner: true, ...extra })).status, 422, "post only");
  assert.deepEqual((await r.draft(r.off.find((l) => l.rank === 31))).body, { reason: "no_house_number" });
  assert.deepEqual(await r.letters(), []);

  const made = (await r.draft(lead)).body;
  assert.deepEqual([made.letter.status, made.held, made.letter.ownerName, made.letter.ownerAddress, made.letter.titleNumber, made.letter.toTheOwner, made.letter.problems], ["waiting_for_you", null, "The Owner", "1 Fixture Lark Row\nZZ1 1ZZ", null, true, []]);
  assert.equal(made.letter.body, `Dear Owner,\n\nI am writing to ask whether you would consider selling 1 Fixture Lark Row, ZZ1 1ZZ.\n\nA fixture line about who is writing and how to reach them.${CLOSING}`);
  const [row] = await r.letters();
  assert.deepEqual([row.to_the_owner, row.owner_name, row.title_number, row.title_entered_by, row.batch_id], [true, "The Owner", null, r.client.clientId, null]);
  // What waits is one exact file, addressed to The Owner at the house.
  const pdf = (await r.s.call("GET", `/v1/property/letters/${made.letter.id}/pdf`, undefined, { raw: true })).bytes;
  assert.equal(sha(pdf), made.letter.pdfSha256);
  assert.match(pdf.toString("latin1"), /\(The Owner\) Tj[\s\S]*\(1 Fixture Lark Row\) Tj[\s\S]*\(ZZ1 1ZZ\) Tj/);
  // No title was bought or looked up, and the lead still holds nothing about a person.
  assert.equal((await db.rows("select count(*)::int as n from proposals where tenant_id = $1 and action_type like 'property.buy_title%'", [r.client.tenantId]))[0].n, 0);
  assert.ok(!/owner|name|phone|email/i.test(Object.keys((await r.s.call("GET", `/v1/property/houses/${lead.id}`)).body.house.lead).join(" ")));
  // The lead's row in the list says a letter waits.
  assert.deepEqual((await r.list("?q=1%20Fixture%20Lark"))[0].open, [{ type: "letter", kind: null, status: "waiting_for_you" }]);

  // The yes is the client's alone; in dry run it is recorded, used up, and nothing is posted.
  assert.deepEqual((await r.decide(made.letter, "send", { as: "owner" })).body, { reason: "wrong_account" });
  assert.deepEqual((await r.decide({ ...made.letter, payloadHash: "0".repeat(64) })).body, { reason: "payload_mismatch" });
  assert.deepEqual((await r.decide(made.letter)).body, { status: "approved_not_sent", reason: "dry_run", note: DRY_NOTE });
  const [approval] = await r.approvals();
  assert.deepEqual([approval.status, approval.consumed_at !== null, approval.decided_by, approval.action_type], ["approved", true, r.client.clientId, "property.post_letter"]);
  assert.deepEqual(await r.actions(), []);

  // Typing a name from the title is still possible: the letter is then an ordinary one, and needs its yes again.
  const typed = (await r.edit(made.letter.id, { ownerName: "A. Fixture-Owner", ownerAddress: "9 Fixture Quill Row\nFixtureton\nZZ9 9ZZ", titleNumber: "ZZ123456" })).body;
  assert.deepEqual([typed.letter.status, typed.letter.ownerName, typed.letter.toTheOwner, typed.letter.titleNumber], ["waiting_for_you", "A. Fixture-Owner", false, "ZZ123456"]);
  assert.equal((await r.letters())[0].to_the_owner, false);
  // And a letter with a typed name can be drafted for a lead as before.
  const other = (await r.draft(r.off[1], {})).body;
  assert.deepEqual([other.letter.status, other.held, other.letter.toTheOwner], ["draft", "no_title_details", false]);
});

test("every guard on a letter holds for one to The Owner: the closing, the do-not-contact list, a pass, the privacy wording in live mode, the daily cap, and the kill switch", async () => {
  const post = createStubPostProvider({ costPence: 111 });
  const r = await room({ mode: "live", post });
  const [a, b, c, d, e] = r.off;
  // Live, with no privacy wording: it cannot wait for a yes.
  const held = (await r.draft(a)).body;
  assert.deepEqual([held.letter.status, held.held, held.letter.payloadHash], ["draft", "privacy_wording_missing", null]);
  assert.deepEqual((await r.decide({ ...held.letter, payloadHash: "0".repeat(64) })).body, { reason: "privacy_wording_missing" });
  assert.deepEqual(await r.approvals(), []);
  await r.wording();
  // The closing is locked.
  const waiting = (await r.draft(a)).body.letter;
  assert.equal(waiting.status, "waiting_for_you");
  const cut = (await r.edit(waiting.id, { body: waiting.body.replace(CLOSING, "\n\nCheers") })).body;
  assert.deepEqual([cut.letter.status, cut.held], ["draft", "fails_checks"]);
  assert.match(cut.letter.problems.join(" "), /the closing is fixed/);
  // The house's own address on the do-not-contact list: no letter waits, and one already waiting cannot be approved.
  const forB = (await r.draft(b)).body.letter;
  const suppress = (lead) => r.s.call("POST", "/v1/property/suppressions", { kind: "postal_address", value: `${lead.address}, ${lead.postcode}`, reason: "Asked not to be written to" });
  await suppress(b);
  assert.deepEqual((await r.decide(forB)).body, { reason: "suppressed" });
  await suppress(c);
  assert.deepEqual([(await r.draft(c)).body.letter.status, (await r.draft(c)).body.held], ["draft", "suppressed"]);
  // Passed on: what was waiting is set aside and nothing new is drafted.
  const forD = (await r.draft(d)).body.letter;
  await r.s.call("POST", `/v1/property/houses/${d.id}/decision`, { decision: "pass", reason: "A fixture reason." });
  assert.deepEqual([(await r.letters()).find((l) => l.property_letter_id === forD.id).not_sent_reason, (await r.draft(d)).body, (await r.decide(forD)).body], ["house_passed", { reason: "house_passed" }, { reason: "house_passed" }]);
  assert.deepEqual(post.posted, []);

  // The daily cap is the gateway's: one a day here. The first goes; the second keeps its yes and is not posted.
  await r.setCap(1, 2);
  const first = (await r.draft(a)).body.letter;
  const second = (await r.draft(e)).body.letter;
  assert.deepEqual((await r.decide(first)).body, { status: "sent" });
  assert.deepEqual((await r.decide(second)).body, { status: "approved", reason: "cap_exceeded" });
  assert.deepEqual(post.posted.map((p) => [p.recipientName, p.recipientAddress]), [["The Owner", ["1 Fixture Lark Row", "ZZ1 1ZZ"]]]);
  assert.match(post.posted[0].pdf.toString("latin1"), /FIXTURE PRIVACY WORDING/);
  assert.deepEqual((await r.actions()).map((x) => [x.status, x.action_type]), [["executed", "property.post_letter"]]);
  // Everything stopped: nothing new can wait for a yes.
  await r.s.call("POST", "/v1/kill-switch", { on: true }, { as: "owner" });
  const stopped = (await r.draft(r.off[5])).body;
  assert.deepEqual([stopped.letter.status, stopped.held], ["draft", "kill_switch"]);
  assert.deepEqual((await r.prepare(3)).body, { reason: "kill_switch" });
  assert.equal(post.posted.length, 1);
});

test("letters prepared together: which leads, what is shown, and nothing made when the client's letter is not ready", async () => {
  const r = await room({ template: false });
  // What a request to prepare may be.
  for (const bad of [{ n: 0 }, { n: 201 }, { n: 2.5 }, { n: "5" }, { n: 5, filter: { market: "on" } }, { n: 5, filter: { list: "off" } }, { n: 5, filter: { colour: "red" } }, { n: 5, filter: "all" }, { n: 5, to: "everyone" }]) {
    assert.equal((await r.s.call("POST", "/v1/property/letter-batches", bad)).status, 422, JSON.stringify(bad));
  }
  // The default letter still has parts only the client can write: every letter would fail the same check, so none is made.
  assert.deepEqual((await r.prepare(5)).body, { reason: "letter_not_ready" });
  assert.deepEqual([await r.letters(), (await db.rows("select count(*)::int as n from property_letter_batches where tenant_id = $1", [r.client.tenantId]))[0].n], [[], 0]);
  await r.s.call("POST", "/v1/property/templates/letter", { body: TEMPLATE });

  // Not these: one passed on, one with a letter already, one the client said not to post, one on the do-not-contact list.
  const [p1, p2, p3, p4, ...rest] = r.off;
  await r.s.call("POST", `/v1/property/houses/${p1.id}/decision`, { decision: "pass", reason: "A fixture reason." });
  const already = (await r.draft(p2)).body.letter;
  const refused = (await r.draft(p3)).body.letter;
  await r.decide(refused, "dont_send");
  await r.s.call("POST", "/v1/property/suppressions", { kind: "postal_address", value: `${p4.address}, ${p4.postcode}`, reason: "Asked not to be written to" });
  // The owner may prepare (as for any draft); the yes will be the client's.
  const made = await r.prepare(6, { sell: "2" }, { as: "owner" });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const batch = made.body.batch;
  const expected = rest.filter((l) => l.sellRating >= 2).slice(0, 6);
  const mine = (await r.letters()).filter((l) => l.batch_id === batch.id);
  assert.deepEqual(mine.map((l) => l.property_id), expected.map((l) => l.id), "the best-ranked that match, not for sale, in rank order");
  assert.ok(mine.every((l) => l.status === "waiting" && l.to_the_owner && l.owner_name === "The Owner" && l.approval_id && l.created_by === r.client.ownerId));
  assert.deepEqual([batch.asked, batch.prepared, batch.count, batch.stopped, batch.mode, batch.decidedAt, batch.filter.minSell], [6, 6, 6, null, "dry_run", null, 2]);
  assert.deepEqual(batch.standing, { waiting: 6, approved: 0, approvedNotSent: 0, posted: 0, failed: 0, setAside: 0, held: 0 });
  // The first three, exactly: the recipient block, the words, the hash a yes to each would carry; and the wording they came from.
  assert.equal(batch.first.length, 3);
  for (const [i, shown] of batch.first.entries()) {
    const lead = expected[i];
    const own = (await r.s.call("GET", `/v1/property/houses/${lead.id}`)).body.letters[0];
    assert.deepEqual(shown, { id: own.id, propertyId: lead.id, status: "waiting_for_you", recipient: ["The Owner", lead.address, lead.postcode], body: own.body, payloadHash: own.payloadHash });
    assert.equal(shown.body, `Dear Owner,\n\nI am writing to ask whether you would consider selling ${lead.address}, ${lead.postcode}.\n\nA fixture line about who is writing and how to reach them.${CLOSING}`);
  }
  assert.deepEqual([batch.template.body, batch.template.closing, batch.template.privacySupplied], [TEMPLATE, CLOSING.trim(), false]);
  assert.match(batch.template.smallPrint, /PRIVACY WORDING NOT SUPPLIED/);
  assert.match(batch.shownHash, /^[0-9a-f]{64}$/);
  // Each letter went to the gateway by itself: a proposal and an approval apiece, none approved, nothing carried out.
  assert.equal((await db.rows("select count(*)::int as n from proposals where tenant_id = $1 and action_type = 'property.post_letter' and decision = 'await_approval'", [r.client.tenantId]))[0].n, 8);
  assert.deepEqual([(await r.approvals()).filter((a) => a.status === "pending").length, (await r.actions()).length], [7, 0]);
  // Events say how many, never which.
  const events = await db.rows("select summary, payload from events where tenant_id = $1 and reason_code = 'letters_prepared'", [r.client.tenantId]);
  assert.deepEqual(events, [{ summary: "6 letters to owners were prepared together", payload: { prepared: 6, asked: 6 } }]);
  // A second batch takes the next leads, never the same ones; asked for more than there are, it prepares what there is.
  const next = (await r.prepare(200)).body.batch;
  const second = (await r.letters()).filter((l) => l.batch_id === next.id);
  assert.equal(second.some((l) => mine.some((m) => m.property_id === l.property_id) || [p1.id, p2.id, p3.id, p4.id].includes(l.property_id)), false);
  assert.deepEqual([next.asked, next.prepared, next.count, second.length], [200, r.off.length - 4 - 6, r.off.length - 4 - 6, r.off.length - 4 - 6]);
  assert.deepEqual((await r.prepare(5)).body, { reason: "no_leads_match" });
  assert.equal(already.status, "waiting_for_you");
  // Another tenant sees none of it.
  const other = await db.serve(await db.newClient());
  assert.deepEqual([(await other.call("GET", `/v1/property/letter-batches/${batch.id}`)).status, (await other.call("POST", `/v1/property/letter-batches/${batch.id}/decision`, { decision: "send", shownHash: batch.shownHash })).status, (await other.call("GET", "/v1/property/letter-batches")).body.batches], [404, 404, []]);
  assert.deepEqual((await r.s.call("GET", "/v1/property/letter-batches")).body.batches.map((b) => `${b.id} ${b.count}`).sort(), [`${next.id} ${next.count}`, `${batch.id} 6`].sort(), "the two that prepared anything, and not the one that found nothing");
});

test("one yes for a batch: only the client's, only for what was shown, recorded on every letter by the ordinary path; in dry run nothing is posted", async () => {
  const post = createStubPostProvider({ costPence: 111 });
  const r = await room({ post }); // dry run: the post provider is never built into the room
  const batch = (await r.prepare(8)).body.batch;
  assert.equal(batch.count, 8);
  // Not without the hash of what was shown; not the owner's; not for anything but what was shown.
  assert.equal((await r.s.call("POST", `/v1/property/letter-batches/${batch.id}/decision`, { decision: "send" })).status, 422);
  assert.equal((await r.s.call("POST", `/v1/property/letter-batches/${batch.id}/decision`, { decision: "approve", shownHash: batch.shownHash })).status, 422);
  assert.deepEqual((await r.answer(batch, "send", { as: "owner" })).body, { reason: "wrong_account" });
  assert.deepEqual((await r.answer(batch, "send", undefined, "0".repeat(64))).body, { reason: "not_what_was_shown" });
  assert.equal((await r.approvals()).filter((a) => a.status !== "pending").length, 0, "no letter was approved by any of those");
  // One of the letters is changed after the batch was shown: the yes for what was shown before is refused, until it is shown again.
  const [changed] = (await r.letters()).filter((l) => l.batch_id === batch.id);
  const edited = (await r.edit(changed.property_letter_id, { body: changed.body.replace("A fixture line", "A changed fixture line") })).body.letter;
  assert.equal(edited.status, "waiting_for_you");
  assert.deepEqual((await r.answer(batch)).body, { reason: "not_what_was_shown" });
  const again = await r.show(batch.id);
  assert.notEqual(again.shownHash, batch.shownHash);
  assert.match(again.first[0].body, /A changed fixture line/);
  // The yes.
  const yes = await r.answer(again);
  assert.equal(yes.status, 200, JSON.stringify(yes.body));
  assert.deepEqual(yes.body.result, { yes: 8, posted: 0, approvedNotSent: 8, waiting: 0, waitingFor: {}, refused: 0, refusedFor: {}, note: "Dry run: these letters would have been posted. Nothing was posted." });
  assert.deepEqual([yes.body.batch.count, yes.body.batch.standing, yes.body.batch.decidedAt !== null], [0, { waiting: 0, approved: 0, approvedNotSent: 8, posted: 0, failed: 0, setAside: 0, held: 0 }, true]);
  // On the record: every letter has its own approval, approved by the client and used up; nothing was carried out or posted.
  const mine = (await r.letters()).filter((l) => l.batch_id === batch.id);
  assert.ok(mine.every((l) => l.status === "approved_not_sent" && l.approved_mode === "dry_run" && l.not_sent_reason === "dry_run"));
  const approvals = await r.approvals();
  const used = approvals.filter((a) => mine.some((l) => l.approval_id === a.approval_id));
  assert.deepEqual([used.length, used.every((a) => a.status === "approved" && a.consumed_at !== null && a.decided_by === r.client.clientId)], [8, true]);
  assert.equal((await db.rows("select count(*)::int as n from events where tenant_id = $1 and type = 'approved' and action_type = 'property.post_letter'", [r.client.tenantId]))[0].n, 8, "each yes went through the approvals code");
  assert.deepEqual([await r.actions(), post.posted], [[], []]);
  const [stored] = await db.rows("select decided_by, decided_hash, shown_hash, prepared from property_letter_batches where property_letter_batch_id = $1", [batch.id]);
  assert.deepEqual([stored.decided_by, stored.decided_hash, stored.prepared], [r.client.clientId, again.shownHash, 8]);
  // Pressing again in dry run asks for nothing: a yes already recorded there is spent.
  assert.deepEqual((await r.answer(yes.body.batch)).body, { reason: "nothing_to_approve" });
  // Each letter is still its own: one can be read, and its own card says what a dry-run yes means.
  const own = (await r.s.call("GET", `/v1/property/houses/${mine[1].property_id}`)).body.letters[0];
  assert.deepEqual([own.status, own.note, own.batchId, own.toTheOwner], ["approved_not_sent", DRY_NOTE, batch.id, true]);

  // "Don't post these": the letters are set aside, their waits withdrawn, and the leads may be written to another time.
  const second = (await r.prepare(4)).body.batch;
  assert.equal((await r.answer(second, "dont_send", { as: "owner" })).status, 409);
  const dropped = (await r.answer(second, "dont_send")).body;
  assert.deepEqual([dropped.batch.count, dropped.batch.standing.setAside, dropped.result.yes], [0, 4, 0]);
  const aside = (await r.letters()).filter((l) => l.batch_id === second.id);
  assert.ok(aside.every((l) => l.status === "not_sent" && l.not_sent_reason === "batch_set_aside"));
  assert.equal((await r.approvals()).filter((a) => aside.some((l) => l.approval_id === a.approval_id) && a.status === "voided").length, 4);
  const third = (await r.prepare(4)).body.batch;
  assert.deepEqual((await r.letters()).filter((l) => l.batch_id === third.id).map((l) => l.property_id), aside.map((l) => l.property_id), "the same leads, prepared afresh");
});

test("live: the day's cap lets only so many go; the rest keep their yes and wait, go on a later press while the yes lasts, and need a new yes once it has run out", async () => {
  const post = createStubPostProvider({ costPence: 111 });
  const clock = makeClock(new Date("2026-12-02T10:00:00Z")); // a Wednesday
  const r = await room({ mode: "live", post, clock });
  // Live with no privacy wording: nothing is prepared at all.
  assert.deepEqual((await r.prepare(5)).body, { reason: "privacy_wording_missing" });
  await r.wording();
  await r.setCap(2, 2);
  const batch = (await r.prepare(5)).body.batch;
  assert.deepEqual([batch.count, batch.mode, batch.template.privacySupplied, batch.template.smallPrint], [5, "live", true, WORDING]);
  const first = (await r.answer(batch)).body;
  assert.deepEqual(first.result, { yes: 5, posted: 2, approvedNotSent: 0, waiting: 3, waitingFor: { cap_exceeded: 3 }, refused: 0, refusedFor: {}, note: null });
  assert.deepEqual(first.batch.standing, { waiting: 0, approved: 3, approvedNotSent: 0, posted: 2, failed: 0, setAside: 0, held: 0 });
  // The yes is on all five; two were carried out by the gateway, in rank order; three wait with their yes unused.
  const ids = (await r.letters()).filter((l) => l.batch_id === batch.id);
  assert.deepEqual(ids.map((l) => l.status), ["sent", "sent", "approved", "approved", "approved"]);
  const approvals = await r.approvals();
  assert.deepEqual([approvals.filter((a) => a.status === "approved").length, approvals.filter((a) => a.consumed_at !== null).length], [5, 2]);
  assert.deepEqual(post.posted.map((p) => [p.recipientName, p.recipientAddress.join(", ")]), [["The Owner", `${r.off[0].address}, ${r.off[0].postcode}`], ["The Owner", `${r.off[1].address}, ${r.off[1].postcode}`]]);
  assert.deepEqual((await r.actions()).map((a) => a.status), ["executed", "executed"]);
  assert.equal((await db.rows("select count(*)::int as n from proposals where tenant_id = $1 and refusal_reason = 'cap_exceeded'", [r.client.tenantId]))[0].n, 0, "nothing was put to the gateway to get round the cap");
  // The same day, pressing again changes nothing: the cap still holds.
  const sameDay = (await r.answer(first.batch)).body;
  assert.deepEqual([sameDay.result.posted, sameDay.result.waiting, sameDay.result.waitingFor, post.posted.length], [0, 3, { cap_exceeded: 3 }, 2]);
  // The next morning, still within a day of being prepared: shown again (the three that are left), and two more go.
  clock.advance(22 * 60 * 60 * 1000);
  const morning = await r.show(batch.id);
  assert.deepEqual([morning.count, morning.first.length, morning.first[0].propertyId, morning.shownHash !== batch.shownHash], [3, 3, r.off[2].id, true]);
  const secondPress = (await r.answer(morning)).body;
  assert.deepEqual([secondPress.result.yes, secondPress.result.posted, secondPress.result.waiting, post.posted.length], [3, 2, 1, 4]);
  // A day and more after it was prepared, the last one's yes has run out: it is put to wait again, shown again, and needs a new yes.
  clock.advance(DAY);
  assert.deepEqual((await r.answer(secondPress.batch)).body, { reason: "not_what_was_shown" }, "a yes that has run out is not carried over: the letter must be shown again first");
  assert.equal(post.posted.length, 4);
  const later = await r.show(batch.id);
  assert.deepEqual([later.count, later.standing, later.first[0].status], [1, { waiting: 1, approved: 0, approvedNotSent: 0, posted: 4, failed: 0, setAside: 0, held: 0 }, "waiting_for_you"]);
  const last = (await r.answer(later)).body;
  assert.deepEqual([last.result.yes, last.result.posted, last.batch.count, last.batch.standing.posted, post.posted.length], [1, 1, 0, 5, 5]);
  assert.deepEqual(post.posted.map((p) => p.recipientAddress[0]), r.off.slice(0, 5).map((l) => l.address), "each exactly once, best first");
  assert.equal((await r.approvals()).length, 6, "five approvals, and a sixth for the one whose first ran out");
});
