// Letters to the owners of houses that are not on the market. Post only. A real Postgres; the post provider is a
// stub in memory. Every name, address and figure here is a TEST FIXTURE: no owner, house or price here is real.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { openClientDb } from "./property-helpers.js";
import { createStubPostProvider } from "../dist/control/connectors/post.js";
import { createStubTitleProvider, createTitleConnector } from "../dist/control/connectors/title.js";
import { lintLetter } from "../dist/property/letters.js";
import { renderLetterPdf } from "../dist/property/pdf.js";
import { letterTemplate, PRIVACY_PLACEHOLDER } from "../dist/property/templates.js";

const db = openClientDb("letters");
before(() => db.setup());
after(() => db.close());

const OWNER = { ownerName: "A. Fixture-Owner", ownerAddress: "9 Fixture Quill Row\nFixtureton\nZZ9 9ZZ", titleNumber: "ZZ123456" };
const WORDING = "FIXTURE PRIVACY WORDING. Not real wording: it stands in for the text the owner and the client will agree.";
const DRY_NOTE = "Dry run: this letter would have been posted. Nothing was posted.";
const sha = (buffer) => createHash("sha256").update(buffer).digest("hex");
/** The body with the two parts only the client can write filled in. */
const filled = (body) => body.replace(/\[Say here, in your own words[^\]]*\]/, "I live nearby and I am looking for a house to buy on this road.").replace(/\[Say here how[^\]]*\]/, "You can write to me at the address above.");

/** A line added to a letter's own words, above the closing (which is fixed and must stay last). */
const withPs = (body) => body.replace("\n\nYours sincerely,", "\n\nP.S. A fixture line.\n\nYours sincerely,");

async function room(opts = {}) {
  const client = opts.client ?? (await db.newClient());
  const s = await db.serve(client, opts);
  const all = opts.client ? (await s.call("GET", "/v1/property/houses")).body.houses : (await db.withHouses(s)).houses;
  const draft = (house, body, o) => s.call("POST", `/v1/property/houses/${house.id}/letters`, body, o);
  const edit = (id, body, o) => s.call("POST", `/v1/property/letters/${id}`, body, o);
  const decide = (l, decision = "send", o) => s.call("POST", `/v1/property/letters/${l.id}/decision`, { decision, ...(decision === "send" ? { payloadHash: l.payloadHash } : {}) }, o);
  const pdf = (id, o) => s.call("GET", `/v1/property/letters/${id}/pdf`, undefined, { ...o, raw: true });
  const row = async (id) => (await db.rows("select * from property_letters where property_letter_id = $1", [id]))[0];
  const approvals = () => db.rows("select approval_id, status, consumed_at, void_reason, decided_by from approvals a where tenant_id = $1 order by created_at, (select min(seq) from events e where e.approval_id = a.approval_id)", [client.tenantId]);
  const actions = () => db.rows("select status, verified, action_type, outside_reference from actions where tenant_id = $1 order by created_at", [client.tenantId]);
  /** A letter with the title details in and the client's own words written: ready to wait for a yes. */
  const ready = async (house) => {
    const made = (await draft(house, OWNER)).body.letter;
    return (await edit(made.id, { body: filled(made.body) })).body;
  };
  const wording = (privacy, o = { as: "owner" }) => s.call("POST", "/v1/property/letter-wording", { privacy }, o);
  return { client, s, on: all.filter((x) => x.market === "on"), off: all.filter((x) => x.market === "off"), draft, edit, decide, pdf, row, approvals, actions, ready, wording };
}

test("the letter as a PDF: one plain page, the same bytes every time, and the checks on what can be printed", () => {
  const page = { recipient: ["A. Fixture-Owner", "9 Fixture Quill Row", "Fixtureton", "ZZ9 9ZZ"], body: "Dear A. Fixture-Owner,\n\nA fixture letter, with a pound sign: £1 (and brackets).\n\nYours sincerely,\n\nFixture Client", footer: PRIVACY_PLACEHOLDER };
  const one = renderLetterPdf(page);
  const two = renderLetterPdf(page);
  assert.ok(one.pdf.equals(two.pdf), "the same letter is the same file, byte for byte");
  assert.deepEqual([one.fits, one.unprintable], [true, []]);
  const text = one.pdf.toString("latin1");
  assert.ok(text.startsWith("%PDF-1.4\n") && text.trimEnd().endsWith("%%EOF"));
  assert.match(text, /\/BaseFont \/Helvetica/);
  assert.match(text, /\(A\. Fixture-Owner\) Tj/);
  assert.match(text, /with a pound sign: \xa31 \\\(and brackets\\\)\./);
  assert.match(text, /PRIVACY WORDING NOT SUPPLIED/);
  assert.ok(!/\/CreationDate|\/ModDate|\/ID /.test(text), "no date and no id inside the file");
  // Plain: one font, black text, one grey hairline. No images, no shading, no patterns.
  assert.ok(!/\/Shading|\/Pattern|\/XObject|\/ExtGState| sh\b| rg\b/.test(text));
  assert.equal((text.match(/ l S/g) ?? []).length, 1);
  // The cross-reference table points at each object.
  const xref = Number(/startxref\n(\d+)/.exec(text)[1]);
  assert.equal(text.slice(xref, xref + 4), "xref");
  for (const [i, m] of [...text.matchAll(/(\d{10}) 00000 n /g)].entries()) assert.equal(text.slice(Number(m[1])).startsWith(`${i + 1} 0 obj`), true);
  assert.notEqual(sha(renderLetterPdf({ ...page, footer: WORDING }).pdf), sha(one.pdf), "the small print is part of the file");
  assert.equal(renderLetterPdf({ ...page, body: "word ".repeat(4000) }).fits, false);
  assert.deepEqual(renderLetterPdf({ ...page, body: "A fixture \u{1F3E0} letter 中" }).unprintable, ["\u{1F3E0}", "中"]);
  assert.deepEqual(renderLetterPdf({ ...page, body: "It’s a “fixture” – fine." }).unprintable, []);

  // The code checks on a letter.
  const body = filled(letterTemplate({ ownerName: OWNER.ownerName, address: "10 Fixture Larch Row", postcode: "ZZ1 1ZZ", clientName: "Fixture Client" }));
  const good = { owner_name: OWNER.ownerName, owner_address: OWNER.ownerAddress, body };
  assert.deepEqual(lintLetter(good, null), []);
  const has = (letter, pattern) => assert.ok(lintLetter(letter, null).some((p) => pattern.test(p)), JSON.stringify(lintLetter(letter, null)));
  has({ ...good, owner_name: null }, /no owner's name/);
  has({ ...good, owner_address: null }, /no address to post to/);
  has({ ...good, owner_address: "9 Fixture Quill Row" }, /between 2 and 7 lines/);
  has({ ...good, owner_address: "9 Fixture Quill Row\nFixtureton" }, /postcode/);
  has({ ...good, body: letterTemplate({ ownerName: OWNER.ownerName, address: "10 Fixture Larch Row", postcode: "ZZ1 1ZZ", clientName: "Fixture Client" }) }, /square brackets/);
  has({ ...good, body: `${body}\n\n${"word ".repeat(4000)}`.slice(0, 3900) }, /one page/);
  has({ ...good, body: `${body} 中` }, /cannot be printed/);
});

test("no title details, no proposal: the owner's name and address are typed in by a person, and only then does the letter wait", async () => {
  const r = await room();
  const house = r.off[0];
  const made = await r.draft(house, {});
  assert.equal(made.status, 200);
  assert.deepEqual([made.body.letter.status, made.body.letter.ownerName, made.body.letter.ownerAddress, made.body.letter.payloadHash, made.body.held], ["draft", null, null, null, "no_title_details"]);
  assert.match(made.body.letter.body, /^Dear \[the owner's name, from the title\],\n\nI am writing to ask whether you would consider selling 9 Fixture Kestrel Row, ZZ9 9ZZ\./);
  assert.deepEqual(await r.approvals(), []);
  assert.deepEqual((await r.decide({ id: made.body.letter.id, payloadHash: "0".repeat(64) })).body, { reason: "no_title_details" });
  // The name and the address go in together, as lines.
  assert.equal((await r.edit(made.body.letter.id, { ownerName: OWNER.ownerName })).status, 422);
  assert.equal((await r.edit(made.body.letter.id, { ownerName: "", ownerAddress: OWNER.ownerAddress })).status, 422);
  const titled = (await r.edit(made.body.letter.id, OWNER)).body;
  assert.deepEqual([titled.letter.status, titled.held, titled.letter.ownerName, titled.letter.ownerAddress, titled.letter.titleNumber], ["draft", "fails_checks", OWNER.ownerName, OWNER.ownerAddress, "ZZ123456"]);
  assert.match(titled.letter.body, /^Dear A\. Fixture-Owner,/, "the name goes into the greeting");
  assert.equal((await r.row(made.body.letter.id)).title_entered_by, r.client.clientId);
  // With the client's own words in place of the parts in brackets, it waits for the client's yes.
  const ready = (await r.edit(made.body.letter.id, { body: filled(titled.letter.body) })).body;
  assert.deepEqual([ready.letter.status, ready.held, ready.letter.problems], ["waiting_for_you", null, []]);
  assert.match(ready.letter.payloadHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(ready.letter.notes, ["The privacy wording has not been supplied. This letter carries a placeholder in its place and cannot be posted for real until the wording is agreed."]);
  // The house snapshot and the events say only that a letter waits.
  const snapshot = (await r.s.call("GET", "/v1/house")).body;
  assert.deepEqual([snapshot.rooms[0].state, snapshot.rooms[0].proposal.actionType, snapshot.rooms[0].proposal.reason], ["waiting", "property.post_letter", "Letter to the owner of a house"]);
  const leaked = /Fixture-Owner|Quill|Kestrel|ZZ123456|live nearby/;
  assert.ok(!leaked.test(JSON.stringify(snapshot)));
  assert.ok(!leaked.test(JSON.stringify(await db.rows("select summary, payload from events where tenant_id = $1", [r.client.tenantId]))), "no name, address or wording in any event");
  // Only for a house that is not on the market; and a letter has nowhere to put an email address or a telephone number.
  assert.deepEqual((await r.draft(r.on[0], OWNER)).body, { reason: "on_the_market" });
  assert.equal((await r.draft({ id: randomUUID() }, OWNER)).status, 404);
  for (const extra of [{ ownerEmail: "owner@fixture.example.test" }, { ownerPhone: "07000 000000" }, { email: "owner@fixture.example.test" }, { phone: "07000 000000" }]) {
    const refused = await r.draft(r.off[1], { ...OWNER, ...extra });
    assert.equal(refused.status, 422);
    assert.match(refused.body.reason, /post only/);
  }
  assert.equal((await db.rows("select count(*)::int as n from property_letters where property_id = $1", [r.off[1].id]))[0].n, 0);
});

test("approved in dry run: a PDF is made and kept, the yes is recorded and spent, and no provider is called", async () => {
  const post = createStubPostProvider({ costPence: 111 }); // fixture price
  const r = await room({ post }); // handed a provider, in dry run: the runtime must not keep it
  const { letter } = await r.ready(r.off[0]);
  assert.equal(letter.status, "waiting_for_you");
  // The PDF that waits is the one that is shown, and its hash is part of what is approved.
  const file = await r.pdf(letter.id);
  assert.deepEqual([file.status, file.type], [200, "application/pdf"]);
  assert.equal(sha(file.bytes), letter.pdfSha256);
  const text = file.bytes.toString("latin1");
  assert.match(text, /\(A\. Fixture-Owner\) Tj/);
  assert.match(text, /\(9 Fixture Quill Row\) Tj/);
  assert.match(text, /PRIVACY WORDING NOT SUPPLIED/);
  const stored = (await db.rows("select payload from approvals where approval_id = $1", [(await r.row(letter.id)).approval_id]))[0].payload;
  assert.deepEqual(Object.keys(stored).sort(), ["body", "letter_id", "owner_address", "owner_name", "pdf_sha256", "property_id"]);
  assert.equal(stored.pdf_sha256, letter.pdfSha256);

  // The owner of the client's tenant cannot give the yes.
  assert.deepEqual((await r.decide(letter, "send", { as: "owner" })).body, { reason: "wrong_account" });
  const done = await r.decide(letter);
  assert.deepEqual([done.status, done.body], [200, { status: "approved_not_sent", reason: "dry_run", note: DRY_NOTE }]);
  const row = await r.row(letter.id);
  assert.deepEqual([row.status, row.approved_mode, row.provider_reference, row.cost_pence, row.sent_at], ["approved_not_sent", "dry_run", null, null, null]);
  assert.equal(sha(row.pdf), letter.pdfSha256, "the PDF that was approved is kept");
  assert.deepEqual((await r.approvals()).map((a) => [a.status, a.decided_by, a.consumed_at !== null]), [["approved", r.client.clientId, true]]);
  assert.deepEqual(await r.actions(), []);
  assert.deepEqual(post.posted, [], "no provider was called");
  assert.deepEqual((await r.s.call("GET", "/v1/property/houses")).body.post, { connected: false });

  // An edit after the yes makes it a draft again, with a new PDF; a new draft for the same house sets the old one aside.
  const edited = (await r.edit(letter.id, { body: withPs(letter.body) })).body.letter;
  assert.deepEqual([edited.status, edited.pdfSha256 !== letter.pdfSha256], ["waiting_for_you", true]);
  const again = (await r.draft(r.off[0], OWNER)).body.letter;
  assert.deepEqual([(await r.row(letter.id)).status, (await r.row(letter.id)).not_sent_reason, again.status], ["not_sent", "replaced_by_a_newer_draft", "draft"]);
  // Another client cannot fetch it.
  const other = await db.newClient();
  const o = await db.serve(other);
  assert.equal((await o.call("GET", `/v1/property/letters/${letter.id}/pdf`, undefined, { raw: true })).status, 404);
});

test("a suppressed postal address is refused, for the owner's address and for the house itself; a house the client passed on gets no letter", async () => {
  const r = await room();
  const suppress = (value) => r.s.call("POST", "/v1/property/suppressions", { kind: "postal_address", value, reason: "Asked not to be written to" });
  assert.deepEqual((await suppress("9 fixture quill row, FIXTURETON,  zz9 9zz")).body, { ok: true, added: true }, "however it is typed");
  const held = await r.ready(r.off[0]);
  assert.deepEqual([held.letter.status, held.held], ["draft", "suppressed"]);
  assert.deepEqual(await r.approvals(), []);
  // Posting it somewhere else is fine; then suppressing the house's own address stops it again.
  const moved = (await r.edit(held.letter.id, { ownerName: OWNER.ownerName, ownerAddress: "2 Fixture Sorrel Row\nFixtureton\nZZ7 7ZZ" })).body;
  assert.equal(moved.letter.status, "waiting_for_you");
  await suppress(`${r.off[0].address}, ${r.off[0].postcode}`);
  assert.deepEqual((await r.decide(moved.letter)).body, { reason: "suppressed" });
  assert.equal((await r.row(held.letter.id)).status, "draft");
  // Passed on: what was waiting is set aside, and nothing new is drafted.
  const waiting = (await r.ready(r.off[1])).letter;
  // (the same owner's address is suppressed above, so give this one its own)
  const own = (await r.edit(waiting.id, { ownerName: "B. Fixture-Owner", ownerAddress: "4 Fixture Teasel Row\nFixtureton\nZZ8 8ZZ" })).body.letter;
  assert.equal(own.status, "waiting_for_you");
  await r.s.call("POST", `/v1/property/houses/${r.off[1].id}/decision`, { decision: "pass", reason: "Fixture reason" });
  assert.deepEqual([(await r.row(own.id)).status, (await r.row(own.id)).not_sent_reason], ["not_sent", "house_passed"]);
  assert.deepEqual((await r.draft(r.off[1], OWNER)).body, { reason: "house_passed" });
});

test("live: a letter cannot wait, be approved or go while the privacy wording is a placeholder, and the wording is the owner's to supply", async () => {
  const post = createStubPostProvider({ costPence: 111 });
  const r = await room({ mode: "live", post });
  const held = await r.ready(r.off[0]);
  assert.deepEqual([held.letter.status, held.held], ["draft", "privacy_wording_missing"]);
  assert.deepEqual(await r.approvals(), []);
  assert.match((await r.pdf(held.letter.id)).bytes.toString("latin1"), /PRIVACY WORDING NOT SUPPLIED/, "it can still be looked at");

  // The wording is stored by the owner, not the client, and not from this code.
  assert.deepEqual((await r.wording(WORDING, { as: "client" })).body, { reason: "not_permitted" });
  assert.equal((await r.wording("")).status, 422);
  assert.equal((await r.wording("[to be agreed]")).status, 422, "a placeholder is not wording");
  assert.deepEqual((await r.wording(WORDING)).body, { ok: true, supplied: true });
  assert.deepEqual((await r.s.call("GET", "/v1/property/houses")).body.letterWording, { supplied: true });

  const ready = (await r.edit(held.letter.id, { body: withPs(held.letter.body) })).body;
  assert.deepEqual([ready.letter.status, ready.held, ready.letter.notes], ["waiting_for_you", null, []]);
  const file = (await r.pdf(ready.letter.id)).bytes.toString("latin1");
  assert.match(file, /FIXTURE PRIVACY WORDING/);
  assert.ok(!/PRIVACY WORDING NOT SUPPLIED/.test(file));

  // Posted through the provider behind the interface (here a stub): once, with exactly the PDF that was approved.
  const done = await r.decide(ready.letter);
  assert.deepEqual(done.body, { status: "sent" });
  assert.equal(post.posted.length, 1);
  assert.equal(sha(post.posted[0].pdf), ready.letter.pdfSha256);
  assert.deepEqual([post.posted[0].recipientName, post.posted[0].recipientAddress], [OWNER.ownerName, ["9 Fixture Quill Row", "Fixtureton", "ZZ9 9ZZ"]]);
  const row = await r.row(ready.letter.id);
  assert.deepEqual([row.status, row.approved_mode, row.provider, row.provider_reference, row.cost_pence], ["sent", "live", "stub", "stub-letter-1", 111]);
  assert.deepEqual(await r.actions(), [{ status: "executed", verified: true, action_type: "property.post_letter", outside_reference: "stub-letter-1" }]);
  assert.deepEqual((await r.decide(ready.letter)).body, { reason: "already_sent" });
  assert.equal(post.posted.length, 1);

  // The wording changes while another letter waits: what waits is no longer what would be posted, so its yes is refused.
  const second = (await r.ready(r.off[1])).letter;
  const own = (await r.edit(second.id, { ownerName: "B. Fixture-Owner", ownerAddress: "4 Fixture Teasel Row\nFixtureton\nZZ8 8ZZ" })).body.letter;
  await r.wording(`${WORDING} Changed.`);
  const stale = await r.decide(own);
  assert.deepEqual([stale.status, stale.body], [409, { reason: "payload_mismatch" }]);
  assert.equal(post.posted.length, 1);
  const fresh = (await r.s.call("GET", `/v1/property/houses/${r.off[1].id}`)).body.letters[0];
  assert.deepEqual([fresh.status, fresh.pdfSha256 !== own.pdfSha256], ["waiting_for_you", true]);
});

test("live with no post provider connected (as it is today): approved and waiting, nothing posted; and a dry-run yes never posts after the switch", async () => {
  const dry = await room();
  await dry.wording(WORDING);
  const { letter } = await dry.ready(dry.off[0]);
  await dry.decide(letter);
  await dry.s.close();

  const none = await room({ client: dry.client, mode: "live", post: null });
  assert.deepEqual((await none.s.call("GET", "/v1/property/houses")).body.post, { connected: false });
  const other = (await none.ready(none.off[1])).letter;
  const own = (await none.edit(other.id, { ownerName: "B. Fixture-Owner", ownerAddress: "4 Fixture Teasel Row\nFixtureton\nZZ8 8ZZ" })).body.letter;
  assert.deepEqual((await none.decide(own)).body, { status: "approved", reason: "post_not_connected" });
  assert.deepEqual(await none.actions(), []);
  await none.s.close();

  const post = createStubPostProvider({ costPence: 111 });
  const live = await room({ client: dry.client, mode: "live", post });
  const [first] = await live.approvals();
  assert.equal((await live.s.runtime.gateway.executeApproval({ tenantId: live.client.tenantId, approvalId: first.approval_id })).reason, "already_used");
  assert.equal((await live.s.call("POST", `/v1/approvals/${first.approval_id}`, { decision: "approve", payloadHash: letter.payloadHash })).body.status, "refused");
  assert.deepEqual(post.posted, [], "the yes given in dry run posted nothing");
  assert.equal((await live.row(letter.id)).status, "approved_not_sent");
  // A new yes, given now, posts it.
  assert.deepEqual((await live.decide(letter)).body, { status: "sent" });
  assert.equal(post.posted.length, 1);
  // A provider that fails after being handed the letter: it may have gone. Recorded as failed, never tried again.
  const failing = await room({ mode: "live", post: createStubPostProvider({ costPence: 111, failWith: "provider_error" }) });
  await failing.wording(WORDING);
  const l = (await failing.ready(failing.off[0])).letter;
  assert.deepEqual((await failing.decide(l)).body, { status: "failed", reason: "post_failed:provider_error" });
  assert.deepEqual((await failing.decide(l)).body, { reason: "already_tried" });
});

test("buying a title: an interface with a stub behind it, and no way to spend money without a provider and a cap", async () => {
  const none = createTitleConnector({ provider: null });
  await assert.rejects(none.execute({ payload: {}, actionKey: "k" }), (err) => err.code === "title_not_connected");
  const provider = createStubTitleProvider({ titleNumber: "ZZ123456", costPence: 700, owners: [{ name: "A. Fixture-Owner", address: ["9 Fixture Quill Row", "Fixtureton", "ZZ9 9ZZ"] }] });
  const result = await createTitleConnector({ provider }).execute({ payload: { address: "10 Fixture Larch Row", postcode: "ZZ1 1ZZ", title_number: null, fee_pence: 700 }, actionKey: "fixture-key" });
  assert.deepEqual([result.reference, result.output.cost_pence, result.output.owners.length, provider.bought[0].idempotencyKey], ["stub-title-1", 700, 1, "fixture-key"]);
  // On a client's tenant as seeded there is no money cap for titles, so the gateway refuses the action outright.
  const r = await room();
  const res = await r.s.runtime.gateway.submit({
    tenantId: r.client.tenantId, businessId: r.client.businessId, department: "property", actionType: "property.buy_title",
    payload: { property_id: r.off[0].id, address: r.off[0].address, postcode: r.off[0].postcode, title_number: null, fee_pence: 700 }, reason: "test fixture", actionKey: `fixture-${randomUUID()}`,
  });
  assert.deepEqual([res.outcome, res.reason], ["refused", "cap_not_configured"]);
  // There is no route that buys one.
  assert.equal((await r.s.call("POST", `/v1/property/houses/${r.off[0].id}/title`, {})).status, 404);
});
