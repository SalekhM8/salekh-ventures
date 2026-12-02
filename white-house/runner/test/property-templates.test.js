// The client's own wording: templates stored per tenant, edited by the client, and the rules no edit can remove.
// Every name, address and figure here is a TEST FIXTURE. No house, agent or person here is real.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { openClientDb } from "./property-helpers.js";
import { buildEmail, buildLetter, DEFAULT_TEMPLATES, emailTemplate, letterClosing, letterTemplate, PLACEHOLDERS, validateTemplate } from "../dist/property/templates.js";
import { lintLetter } from "../dist/property/letters.js";

const db = openClientDb("templates");
before(() => db.setup());
after(() => db.close());

const AGENT = { name: "Fixture Agents", email: "sales@fixture-agents.example.test" };
const OWNER = { ownerName: "A. Fixture-Owner", ownerAddress: "9 Fixture Quill Row\nFixtureton\nZZ9 9ZZ" };
const FACTS = { address: "1 Fixture Alder Row", postcode: "ZZ1 1ZZ", agentName: null, clientName: "Fixture Client", offerAmount: null };

async function room(opts = {}) {
  const client = await db.newClient();
  const s = await db.serve(client, opts);
  const { on, off } = await db.withHouses(s);
  const get = (kind, o) => s.call("GET", `/v1/property/templates/${kind}`, undefined, o);
  const save = (kind, body, o) => s.call("POST", `/v1/property/templates/${kind}`, body, o);
  const reset = (kind, o) => s.call("POST", `/v1/property/templates/${kind}/reset`, {}, o);
  const preview = (kind, body, o) => s.call("POST", `/v1/property/templates/${kind}/preview`, body ?? {}, o);
  return { client, s, on, off, get, save, reset, preview };
}

test("the defaults, written with named placeholders, give exactly the words they gave before", () => {
  assert.deepEqual(Object.keys(DEFAULT_TEMPLATES).sort(), ["contact", "enquire", "letter", "offer", "viewing"]);
  for (const kind of ["enquire", "viewing", "offer", "letter"]) assert.deepEqual(validateTemplate(kind, DEFAULT_TEMPLATES[kind]), [], kind);
  assert.equal(emailTemplate("enquire", FACTS).body, "Hello,\n\nI am interested in 1 Fixture Alder Row, ZZ1 1ZZ, which I understand you are marketing.\n\nCould you tell me whether it is still available, and whether there is anything a buyer should know about it?\n\nKind regards,\nFixture Client");
  assert.equal(emailTemplate("enquire", { ...FACTS, agentName: "Fixture Agents" }).body.split("\n")[0], "Hello Fixture Agents,");
  assert.equal(emailTemplate("offer", { ...FACTS, offerAmount: 172500 }).subject, "Offer for 1 Fixture Alder Row, ZZ1 1ZZ, subject to contract");
  assert.match(emailTemplate("offer", FACTS).body, /offer £\[the amount you are offering\] for 1 Fixture Alder Row, ZZ1 1ZZ, subject to contract\./);
  assert.equal(letterTemplate({ ownerName: "A. Fixture-Owner", address: "10 Fixture Larch Row", postcode: "ZZ1 1ZZ", clientName: "Fixture Client" }),
    "Dear A. Fixture-Owner,\n\nI am writing to ask whether you would consider selling 10 Fixture Larch Row, ZZ1 1ZZ.\n\n[Say here, in your own words, who you are and why you are writing.]\n\n[Say here how the owner can reach you.]\n\nYours sincerely,\n\nFixture Client");
  // The fixed list of placeholders, by kind.
  assert.deepEqual(PLACEHOLDERS.enquire, ["address", "asking_price", "client_name", "client_contact", "agent_name", "listing_link"]);
  assert.deepEqual(PLACEHOLDERS.offer, ["address", "asking_price", "offer_figure", "client_name", "client_contact", "agent_name", "listing_link"]);
  assert.deepEqual(PLACEHOLDERS.letter, ["address", "client_name", "owner_name"]);
  assert.deepEqual(PLACEHOLDERS.contact, []);
});

test("the rules a template must keep: known placeholders only, 'subject to contract' and the figure in an offer, no links, length limits", () => {
  const ok = (kind, t) => assert.deepEqual(validateTemplate(kind, t), [], JSON.stringify(t));
  const bad = (kind, t, pattern) => assert.ok(validateTemplate(kind, t).some((p) => pattern.test(p)), `${JSON.stringify(validateTemplate(kind, t))} for ${JSON.stringify(t).slice(0, 90)}`);
  const enquire = DEFAULT_TEMPLATES.enquire;
  ok("enquire", { subject: "About {{address}}", body: "Hello {{ agent_name }},\n\nIs {{address}} still for sale at {{asking_price}}? I saw it here: {{listing_link}}\n\n{{client_name}}\n{{client_contact}}" });
  // Placeholders: unknown ones, ones that belong to another kind, and ones not closed.
  bad("enquire", { ...enquire, body: `${enquire.body}\n{{owner_phone}}` }, /does not know the placeholder \{\{owner_phone\}\}/);
  bad("enquire", { ...enquire, body: `${enquire.body}\n{{offer_figure}}` }, /\{\{offer_figure\}\}/);
  bad("enquire", { ...enquire, body: `${enquire.body}\n{{owner_name}}` }, /\{\{owner_name\}\}/);
  bad("letter", { subject: null, body: "Dear {{owner_name}},\n\nAbout {{address}}, listed at {{asking_price}}." }, /\{\{asking_price\}\}/);
  bad("enquire", { ...enquire, subject: "About {{Address}}" }, /placeholder/);
  for (const broken of ["Hello {{address", "Hello address}}", "Hello {address}", "Hello {{}}", "Hello {{ad dress}}"]) bad("enquire", { ...enquire, body: broken }, /placeholder|curly/);
  // An offer.
  const offer = DEFAULT_TEMPLATES.offer;
  ok("offer", offer);
  bad("offer", { ...offer, body: offer.body.replace("subject to contract", "") }, /must say "subject to contract"/);
  ok("offer", { ...offer, body: offer.body.replace("subject to contract", "SUBJECT TO CONTRACT") });
  bad("offer", { ...offer, body: offer.body.replace("{{offer_figure}}", "a good price") }, /\{\{offer_figure\}\}/);
  bad("offer", { ...offer, body: `${offer.body}\nI can go to £200,000.` }, /money figure/);
  bad("enquire", { ...enquire, body: `${enquire.body}\nI would pay £150,000.` }, /money figure/);
  // No links but the listing's own.
  for (const link of ["See https://fixture.example.test/me", "See www.fixture-client.example.test", "See fixture-client.co.uk for more", "http://x.test"]) bad("enquire", { ...enquire, body: `${enquire.body}\n${link}` }, /link/);
  bad("letter", { subject: null, body: "Dear {{owner_name}},\n\nSee https://fixture.example.test" }, /link/);
  bad("letter", { subject: null, body: "Dear {{owner_name}},\n\nSee {{listing_link}}" }, /\{\{listing_link\}\}/);
  // Length, and what each kind has.
  bad("enquire", { ...enquire, subject: "x".repeat(121) }, /subject is longer than 120/);
  bad("enquire", { ...enquire, body: "x".repeat(3001) }, /longer than 3,000/);
  bad("letter", { subject: null, body: "x".repeat(2001) }, /longer than 2,000/);
  bad("enquire", { ...enquire, subject: "" }, /subject is empty/);
  bad("enquire", { ...enquire, subject: "A\nB" }, /line break/);
  bad("enquire", { ...enquire, body: "  " }, /is empty/);
  bad("letter", { subject: "A subject", body: "Dear {{owner_name}}," }, /letter has no subject/);
  // The line that says how to reach the client: one line, no link, no placeholder. An email address or a number is fine.
  ok("contact", { subject: null, body: "Telephone 07000 000000 or client@fixture-client.example.test" });
  bad("contact", { subject: null, body: "Line one\nLine two" }, /one line/);
  bad("contact", { subject: null, body: "See https://fixture.example.test" }, /link/);
  bad("contact", { subject: null, body: "{{client_name}}" }, /placeholder/);
  bad("contact", { subject: null, body: "x".repeat(201) }, /longer than 200/);
  assert.ok(validateTemplate("sms", enquire).length > 0);
});

test("the letter's closing, which names the sender, is added by code and cannot be edited out of a letter", () => {
  assert.equal(letterClosing("Fixture Client", null), "Yours sincerely,\n\nFixture Client");
  assert.equal(letterClosing("Fixture Client", "Telephone 07000 000000"), "Yours sincerely,\n\nFixture Client\nTelephone 07000 000000");
  const built = buildLetter({ subject: null, body: "Dear {{owner_name}},\n\nA fixture letter about {{address}}." }, { ownerName: "A. Fixture-Owner", address: "10 Fixture Larch Row", postcode: "ZZ1 1ZZ", clientName: "Fixture Client", contact: "Telephone 07000 000000" });
  assert.equal(built, "Dear A. Fixture-Owner,\n\nA fixture letter about 10 Fixture Larch Row, ZZ1 1ZZ.\n\nYours sincerely,\n\nFixture Client\nTelephone 07000 000000");
  // A template that writes its own closing does not get rid of the fixed one.
  assert.ok(buildLetter({ subject: null, body: "Dear {{owner_name}},\n\nBye,\nSomebody Else" }, { ownerName: "A", address: "1 Fixture Row", postcode: "ZZ1 1ZZ", clientName: "Fixture Client", contact: null }).endsWith("\n\nYours sincerely,\n\nFixture Client"));
  const letter = { owner_name: OWNER.ownerName, owner_address: OWNER.ownerAddress, body: built };
  assert.deepEqual(lintLetter(letter, null, "Fixture Client"), []);
  const has = (body) => assert.ok(lintLetter({ ...letter, body }, null, "Fixture Client").some((p) => /closing/.test(p)), body.slice(-60));
  has(built.replace("\n\nYours sincerely,\n\nFixture Client\nTelephone 07000 000000", ""));
  has(built.replace("Fixture Client\nTelephone", "A Friend\nTelephone"));
  has(`${built}\n\nP.S. something after the closing`);
  has(built.replace("Yours sincerely,", "Cheers,"));
  // A letter written before the contact line was set, or after it changed, is still a letter from the same sender.
  assert.deepEqual(lintLetter({ ...letter, body: built.replace("\nTelephone 07000 000000", "") }, null, "Fixture Client"), []);
  assert.deepEqual(lintLetter({ ...letter, body: built.replace("07000 000000", "07000 111111") }, null, "Fixture Client"), []);
  // Filling an email.
  assert.deepEqual(buildEmail("enquire", { subject: "About {{address}} ({{asking_price}})", body: "Hello {{agent_name}},\n{{listing_link}}\n{{client_name}}\n{{client_contact}}" },
    { address: "1 Fixture Alder Row", postcode: "ZZ1 1ZZ", agentName: null, clientName: "Fixture Client", offerAmount: null, askingPrice: 180000, listingUrl: "https://listings.example.test/house/1", contact: null }),
    { subject: "About 1 Fixture Alder Row, ZZ1 1ZZ (£180,000)", body: "Hello,\nhttps://listings.example.test/house/1\nFixture Client" });
});

test("the routes: the client lists, reads, saves and resets their templates; every save is a new version in their name; nobody else can save", async () => {
  const r = await room();
  const list = await r.s.call("GET", "/v1/property/templates");
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.templates.map((t) => [t.kind, t.version, t.isDefault]), [["enquire", 0, true], ["viewing", 0, true], ["offer", 0, true], ["letter", 0, true], ["contact", 0, true]]);
  const letter = list.body.templates.find((t) => t.kind === "letter");
  assert.deepEqual([letter.subject, letter.placeholders], [null, ["address", "client_name", "owner_name"]]);
  // What is locked is shown, and is not part of what can be saved.
  assert.deepEqual(letter.locked, [
    { name: "closing", text: "Yours sincerely,\n\nFixture Client" },
    { name: "privacy", text: "[PRIVACY WORDING NOT SUPPLIED. This block is a placeholder. The wording that tells the owner of the house who is writing, why, where their name and address came from and how to ask not to be contacted again has not been agreed. This letter cannot be posted until it has been.]" },
  ]);
  assert.deepEqual(list.body.templates.find((t) => t.kind === "offer").locked, [{ name: "rule", text: 'An offer always says "subject to contract" and states your figure as {{offer_figure}}.' }]);

  const mine = { subject: "A question about {{address}}", body: "Hello {{agent_name}},\n\nIs {{address}} still available?\n\nThanks,\n{{client_name}}" };
  // The owner of the client's tenant may read, and may not change the client's words. Nor may a call with a bad template.
  assert.equal((await r.get("enquire", { as: "owner" })).status, 200);
  assert.deepEqual((await r.save("enquire", mine, { as: "owner" })).body, { reason: "not_permitted" });
  assert.deepEqual((await r.reset("enquire", { as: "owner" })).body, { reason: "not_permitted" });
  const refused = await r.save("enquire", { ...mine, body: `${mine.body}\n{{owner_phone}}` });
  assert.equal(refused.status, 422);
  assert.match(refused.body.reason, /owner_phone/);
  assert.equal((await r.save("offer", { subject: "Offer", body: "I offer {{offer_figure}} for {{address}}." })).status, 422, "no 'subject to contract'");
  assert.equal((await r.save("nonsense", mine)).status, 404);
  assert.equal((await db.rows("select count(*)::int as n from property_templates where tenant_id = $1", [r.client.tenantId]))[0].n, 0);

  const saved = await r.save("enquire", mine);
  assert.deepEqual([saved.status, saved.body.template.version, saved.body.template.isDefault, saved.body.template.subject, saved.body.template.body], [200, 1, false, mine.subject, mine.body]);
  r.s.clock.advance(60_000);
  const again = await r.save("enquire", { ...mine, subject: "About {{address}}" });
  assert.equal(again.body.template.version, 2);
  assert.equal((await r.save("enquire", { ...mine, subject: "About {{address}}" })).body.template.version, 2, "saving the same words again is not a new version");
  r.s.clock.advance(60_000);
  const back = await r.reset("enquire");
  assert.deepEqual([back.body.template.version, back.body.template.isDefault, back.body.template.body], [3, true, DEFAULT_TEMPLATES.enquire.body]);
  const read = (await r.get("enquire")).body;
  assert.deepEqual(read.history.map((h) => [h.version, h.change, h.by]), [[3, "reset", "Fixture Client"], [2, "saved", "Fixture Client"], [1, "saved", "Fixture Client"]]);
  assert.deepEqual(await db.rows("select version, change, changed_by from property_templates where tenant_id = $1 order by version", [r.client.tenantId]),
    [1, 2, 3].map((version) => ({ version, change: version === 3 ? "reset" : "saved", changed_by: r.client.clientId })));
  // The history is kept: nothing in the table can be changed or removed, by any role.
  for (const pool of [r.client.gatewayDb, r.client.uiDb]) {
    await assert.rejects(pool.tx(r.client.tenantId, (tx) => tx.query("update property_templates set body = 'rewritten'")), /permission denied/);
    await assert.rejects(pool.tx(r.client.tenantId, (tx) => tx.query("delete from property_templates")), /permission denied/);
  }
  // The contact line.
  assert.equal((await r.save("contact", { body: "Telephone 07000 000000" })).status, 200);
  assert.equal((await r.s.call("GET", "/v1/property/templates")).body.templates.find((t) => t.kind === "letter").locked[0].text, "Yours sincerely,\n\nFixture Client\nTelephone 07000 000000");
  // Nothing of a template's words is in an event.
  assert.ok(!/A question about|still available|07000/.test(JSON.stringify(await db.rows("select summary, payload from events where tenant_id = $1", [r.client.tenantId]))));
  // Another client's templates are their own.
  const other = await room();
  assert.equal((await other.get("enquire")).body.template.version, 0);
});

test("a preview fills a template with a made-up house, and says what is wrong with one that breaks a rule, without saving it", async () => {
  const r = await room();
  const preview = await r.preview("offer");
  assert.equal(preview.status, 200);
  assert.deepEqual([preview.body.preview.subject, preview.body.problems], ["Offer for 1 Sample Street, ZZ1 1ZZ, subject to contract", []]);
  assert.match(preview.body.preview.body, /^Hello Sample Agents,\n\nI would like to offer £190,000 for 1 Sample Street, ZZ1 1ZZ, subject to contract\./);
  assert.match(preview.body.note, /made-up house/);
  // Words not saved yet.
  const draft = await r.preview("enquire", { subject: "About {{address}} at {{asking_price}}", body: "Hello {{agent_name}},\n{{listing_link}}\n{{client_name}}" });
  assert.deepEqual(draft.body.preview, { subject: "About 1 Sample Street, ZZ1 1ZZ at £200,000", body: "Hello Sample Agents,\nhttps://listing.example/sample\nFixture Client" });
  const broken = await r.preview("enquire", { subject: "About {{address}}", body: "Hello {{owner_phone}}" });
  assert.equal(broken.status, 200);
  assert.ok(broken.body.problems.some((p) => /owner_phone/.test(p)));
  assert.equal(broken.body.preview, null, "a template that breaks a rule is not filled");
  // The letter, with its locked parts shown after the words.
  const letter = (await r.preview("letter")).body;
  assert.match(letter.preview.body, /^Dear A\. Sample-Owner,\n\nI am writing to ask whether you would consider selling 1 Sample Street, ZZ1 1ZZ\./);
  assert.ok(letter.preview.body.endsWith("Yours sincerely,\n\nFixture Client"));
  assert.match(letter.preview.privacy, /PRIVACY WORDING NOT SUPPLIED/);
  assert.equal((await db.rows("select count(*)::int as n from property_templates where tenant_id = $1", [r.client.tenantId]))[0].n, 0);
  assert.equal((await r.preview("enquire", undefined, { as: "owner" })).status, 200);
});

test("a new draft uses the client's template; a draft already written, waiting or approved keeps its own words when the template changes", async () => {
  const r = await room();
  const before = (await r.s.call("POST", `/v1/property/houses/${r.on[0].id}/messages`, { kind: "enquire", to: AGENT })).body.message;
  assert.equal(before.status, "waiting_for_you");
  const approved = (await r.s.call("POST", `/v1/property/houses/${r.on[1].id}/messages`, { kind: "enquire", to: AGENT })).body.message;
  await r.s.call("POST", `/v1/property/messages/${approved.id}/decision`, { decision: "send", payloadHash: approved.payloadHash });
  const approvals = () => db.rows("select status, void_reason, payload_hash from approvals where tenant_id = $1 order by created_at, payload_hash", [r.client.tenantId]);
  const was = await approvals();

  await r.save("enquire", { subject: "A question about {{address}}", body: "Hello {{agent_name}},\n\nIs {{address}} still available at {{asking_price}}?\n\nThanks,\n{{client_name}}\n{{client_contact}}" });
  await r.save("contact", { body: "Telephone 07000 000000" });
  // The drafts that were already there: the same words, the same hash, the same approval, untouched.
  const now = (await r.s.call("GET", `/v1/property/houses/${r.on[0].id}`)).body.messages[0];
  assert.deepEqual([now.subject, now.body, now.payloadHash, now.status], [before.subject, before.body, before.payloadHash, "waiting_for_you"]);
  assert.equal((await r.s.call("GET", `/v1/property/houses/${r.on[1].id}`)).body.messages[0].body, approved.body);
  assert.deepEqual(await approvals(), was, "no approval was changed, withdrawn or given again");
  // The yes on the old words is still good for the old words.
  assert.equal((await r.s.call("POST", `/v1/property/messages/${before.id}/decision`, { decision: "send", payloadHash: before.payloadHash })).body.status, "approved_not_sent");

  // A new draft is built from the new words.
  const fresh = (await r.s.call("POST", `/v1/property/houses/${r.on[2].id}/messages`, { kind: "enquire", to: AGENT })).body.message;
  assert.equal(fresh.subject, `A question about ${r.on[2].address}, ${r.on[2].postcode}`);
  assert.equal(fresh.body, `Hello Fixture Agents,\n\nIs ${r.on[2].address}, ${r.on[2].postcode} still available at £75,000?\n\nThanks,\nFixture Client\nTelephone 07000 000000`);
  // The asking price is the listing's own figure, so an enquiry may state it. Any other figure is still refused by the checks on the draft.
  assert.deepEqual([fresh.status, fresh.problems], ["waiting_for_you", []]);
  const priced = (await r.s.call("POST", `/v1/property/messages/${fresh.id}`, { body: `${fresh.body}\nI could pay £60,000.` })).body;
  assert.deepEqual([priced.message.status, priced.held], ["draft", "fails_checks"]);
  assert.ok(priced.message.problems.some((p) => /must not contain a price other than the asking price/.test(p)));

  // An offer from the client's own offer template still needs its figure and still says "subject to contract".
  await r.save("offer", { subject: "My offer for {{address}}", body: "Hello {{agent_name}},\n\nMy offer is {{offer_figure}}, subject to contract.\n\n{{client_name}}" });
  const offer = (await r.s.call("POST", `/v1/property/houses/${r.on[3].id}/messages`, { kind: "offer", to: AGENT, offerAmount: 100000 })).body.message;
  assert.deepEqual([offer.status, offer.body], ["waiting_for_you", "Hello Fixture Agents,\n\nMy offer is £100,000, subject to contract.\n\nFixture Client"]);
  // A letter from the client's own letter template: their words, then the closing that cannot be left out.
  await r.save("letter", { body: "Dear {{owner_name}},\n\nWould you sell {{address}}? I am a local buyer." });
  const letter = (await r.s.call("POST", `/v1/property/houses/${r.off[0].id}/letters`, OWNER)).body.letter;
  assert.equal(letter.body, `Dear A. Fixture-Owner,\n\nWould you sell ${r.off[0].address}, ${r.off[0].postcode}? I am a local buyer.\n\nYours sincerely,\n\nFixture Client\nTelephone 07000 000000`);
  assert.equal(letter.status, "waiting_for_you");
  // Taking the closing out of that letter is refused by the checks: it goes back to a draft that cannot wait.
  const cut = (await r.s.call("POST", `/v1/property/letters/${letter.id}`, { body: letter.body.replace(/\n\nYours sincerely,[\s\S]*$/, "") })).body;
  assert.deepEqual([cut.letter.status, cut.held], ["draft", "fails_checks"]);
  assert.ok(cut.letter.problems.some((p) => /closing/.test(p)));
});

test("the rules are enforced again when a draft is built: a stored template that breaks them is not used", async () => {
  const r = await room();
  // Put there behind the routes' backs (as the database's owner): an offer with no "subject to contract", an enquiry with an unknown placeholder.
  const plant = (kind, subject, body) => db.rows(
    "insert into property_templates (tenant_id, business_id, kind, version, subject, body, change, changed_by) values ($1, $2, $3, 1, $4, $5, 'saved', $6)",
    [r.client.tenantId, r.client.businessId, kind, subject, body, r.client.clientId]);
  await plant("offer", "Offer for {{address}}", "I offer {{offer_figure}} for {{address}}. This is binding.");
  await plant("enquire", "About {{address}}", "Hello {{owner_phone}}");
  for (const kind of ["offer", "enquire"]) {
    const res = await r.s.call("POST", `/v1/property/houses/${r.on[0].id}/messages`, { kind, to: AGENT });
    assert.deepEqual([res.status, res.body], [409, { reason: "template_not_valid" }], kind);
  }
  assert.equal((await db.rows("select count(*)::int as n from property_messages where tenant_id = $1", [r.client.tenantId]))[0].n, 0, "no draft was made from either");
  // The list says so, and a reset puts it right.
  const listed = (await r.s.call("GET", "/v1/property/templates")).body.templates.find((t) => t.kind === "offer");
  assert.ok(listed.problems.some((p) => /subject to contract/.test(p)));
  await r.reset("offer");
  assert.equal((await r.s.call("POST", `/v1/property/houses/${r.on[0].id}/messages`, { kind: "offer", to: AGENT })).status, 200);
});
