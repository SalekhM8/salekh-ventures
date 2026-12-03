// Where each house the client has done something about now stands: GET /v1/property/pipeline. A read and nothing else.
// A real Postgres. Every address and name here is a TEST FIXTURE: no house or person is real.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fixtureLeads, openClientDb } from "./property-helpers.js";
import { PIPELINE_SHOWN, STAGES } from "../dist/property/pipeline.js";

const db = openClientDb("pipeline");
before(() => db.setup());
after(() => db.close());

const TEMPLATE = "Dear {{owner_name}},\n\nI am writing to ask whether you would consider selling {{address}}.\n\nA fixture line about who is writing and how to reach them.";
const AGENT = { email: "sales@fixture-agents.example.test" };

async function room(n = 40) {
  const client = await db.newClient();
  const s = await db.serve(client);
  assert.equal((await s.call("POST", "/v1/property/leads/import", { version: "leads-v1", leads: fixtureLeads(n), complete: true }, { as: "owner" })).status, 200);
  assert.equal((await s.call("POST", "/v1/property/templates/letter", { body: TEMPLATE })).status, 200);
  const list = async (query) => (await s.call("GET", `/v1/property/leads?${query}&per=200`)).body.leads;
  const pipeline = async (o) => (await s.call("GET", "/v1/property/pipeline", undefined, o)).body;
  const post = async (route, body, o) => { const r = await s.call("POST", route, body, o); assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.body)}`); return r.body; };
  return { client, s, off: await list("market=off"), on: await list("market=on"), pipeline, post };
}
const placed = (view) => Object.fromEntries(view.stages.map((st) => [st.stage, st.houses.map((h) => h.id)]));
const counts = (view) => Object.fromEntries(view.stages.map((st) => [st.stage, st.count]));
const NONE = Object.fromEntries(STAGES.map((s) => [s, 0]));

test("a room where nothing has been done: every place is there, in order, and empty", async () => {
  const r = await room(8);
  const view = await r.pipeline();
  assert.deepEqual(view.stages.map((s) => s.stage), ["waiting", "interested", "draft", "letter_approved", "email_approved", "replied", "viewing_booked", "viewed", "passed"]);
  assert.deepEqual([counts(view), view.shown, view.stages.every((s) => s.houses.length === 0)], [NONE, PIPELINE_SHOWN, true]);
});

test("each house stands in one place, the first that fits; set-aside letters and cancelled viewings do not put it anywhere", async () => {
  const r = await room();
  const { off, on, post } = r;
  // Interested and nothing more; and a pass.
  await post(`/v1/property/houses/${off[0].id}/decision`, { decision: "interested" });
  await post(`/v1/property/houses/${off[1].id}/decision`, { decision: "pass", reason: "A fixture reason." });
  // A letter waiting for a yes; a letter given its yes (dry run: approved, not posted).
  assert.equal((await post(`/v1/property/houses/${off[2].id}/letters`, { toTheOwner: true })).letter.status, "waiting_for_you");
  const letter = (await post(`/v1/property/houses/${off[3].id}/letters`, { toTheOwner: true })).letter;
  assert.equal((await post(`/v1/property/letters/${letter.id}/decision`, { decision: "send", payloadHash: letter.payloadHash })).status, "approved_not_sent");
  // An enquiry with nobody to go to is a draft; one with an agent waits; one given its yes is approved.
  assert.equal((await post(`/v1/property/houses/${on[0].id}/messages`, { kind: "enquire" })).held, "no_recipient");
  assert.equal((await post(`/v1/property/houses/${on[1].id}/messages`, { kind: "enquire", to: AGENT })).message.status, "waiting_for_you");
  const enquiry = (await post(`/v1/property/houses/${on[2].id}/messages`, { kind: "enquire", to: AGENT })).message;
  assert.equal((await post(`/v1/property/messages/${enquiry.id}/decision`, { decision: "send", payloadHash: enquiry.payloadHash })).status, "approved_not_sent");
  // Viewings: booked, done, and one that was cancelled (which leaves its house nowhere).
  await post(`/v1/property/houses/${off[4].id}/viewings`, { at: "2026-12-09T10:30:00Z", how: "owner" }, { as: "owner" });
  const been = (await post(`/v1/property/houses/${off[5].id}/viewings`, { at: "2026-12-01T10:30:00Z", how: "owner" })).viewing;
  await post(`/v1/property/viewings/${been.id}`, { status: "done" });
  const dropped = (await post(`/v1/property/houses/${off[6].id}/viewings`, { at: "2026-12-10T10:30:00Z", how: "owner" })).viewing;
  await post(`/v1/property/viewings/${dropped.id}`, { status: "cancelled" });
  // A letter the client said no to is set aside: its house is nowhere either.
  const unwanted = (await post(`/v1/property/houses/${off[7].id}/letters`, { toTheOwner: true })).letter;
  await post(`/v1/property/letters/${unwanted.id}/decision`, { decision: "dont_send" });

  const view = await r.pipeline();
  assert.deepEqual(placed(view), {
    waiting: view.stages[0].houses.map((h) => h.id),
    interested: [off[0].id], draft: [on[0].id], letter_approved: [off[3].id], email_approved: [on[2].id], replied: [], viewing_booked: [off[4].id], viewed: [off[5].id], passed: [off[1].id],
  });
  assert.deepEqual(new Set(view.stages[0].houses.map((h) => h.id)), new Set([on[1].id, off[2].id]));
  assert.deepEqual(counts(view), { waiting: 2, interested: 1, draft: 1, letter_approved: 1, email_approved: 1, replied: 0, viewing_booked: 1, viewed: 1, passed: 1 });
  const of = (id) => view.stages.flatMap((s) => s.houses).find((h) => h.id === id);
  // What a house carries: its address, whether it is for sale and how, the decision, what is in hand, its viewings. Nothing about a person.
  const { at, ...waiting } = of(off[2].id);
  assert.match(at, /^2026-12-02T10:00:00\.000Z$/);
  assert.deepEqual(waiting, { id: off[2].id, address: off[2].address, postcode: off[2].postcode, market: "off", priceKind: null, decision: null, needsReply: false, items: [{ type: "letter", kind: null, status: "waiting_for_you", batchId: null }], viewings: [] });
  assert.deepEqual([of(on[1].id).priceKind, of(on[1].id).items], ["asking", [{ type: "email", kind: "enquire", status: "waiting_for_you", batchId: null }]]);
  assert.deepEqual(of(on[2].id).items, [{ type: "email", kind: "enquire", status: "approved_not_sent", batchId: null }]);
  assert.deepEqual(of(on[0].id).items, [{ type: "email", kind: "enquire", status: "draft", batchId: null }]);
  assert.deepEqual(of(off[4].id).viewings, [{ at: "2026-12-09T10:30:00.000Z", status: "booked" }]);
  assert.deepEqual(of(off[5].id).viewings, [{ at: "2026-12-01T10:30:00.000Z", status: "done" }]);
  assert.deepEqual([of(off[0].id).decision, of(off[1].id).decision], ["interested", "pass"]);
  const text = JSON.stringify(view);
  for (const never of ["fixture-agents.example.test", "The Owner", "Dear ", "A fixture reason", "payloadHash"]) assert.ok(!text.includes(never), never);

  // A house moves as more is done: a pass outranks everything, and marking it interested again puts it back by what it has.
  await post(`/v1/property/houses/${off[4].id}/decision`, { decision: "pass", reason: "Another fixture reason." });
  await post(`/v1/property/houses/${off[5].id}/letters`, { toTheOwner: true });
  await post(`/v1/property/houses/${off[0].id}/viewings`, { at: "2026-12-11T09:00:00Z", how: "owner" });
  const later = placed(await r.pipeline());
  assert.deepEqual([later.passed.includes(off[4].id), later.viewing_booked, later.waiting.includes(off[5].id), later.viewed, later.interested], [true, [off[0].id], true, [], []]);
  // Letters prepared together say so, so that they can be shown as one thing to read and answer.
  const batch = (await post("/v1/property/letter-batches", { n: 2, filter: {} })).batch;
  const together = (await r.pipeline()).stages[0].houses.filter((h) => h.items.some((i) => i.batchId === batch.id));
  assert.deepEqual([batch.count, together.length, together.every((h) => h.items.length === 1 && h.items[0].status === "waiting_for_you")], [2, 2, true]);
});

test("it is a read: the client, the owner and nobody else; nothing is written; another client's room is its own", async () => {
  const r = await room(12);
  const other = await room(12);
  await r.post(`/v1/property/houses/${r.off[0].id}/decision`, { decision: "interested" });
  const before = await db.rows("select (select count(*)::int from events where tenant_id = $1) as events, (select count(*)::int from approvals where tenant_id = $1) as approvals, (select max(updated_at) from properties where tenant_id = $1) as touched", [r.client.tenantId]);
  const asClient = await r.pipeline();
  const asOwner = await r.pipeline({ as: "owner" });
  assert.deepEqual(asOwner, asClient);
  assert.equal(counts(asClient).interested, 1);
  assert.deepEqual(counts(await other.pipeline()), NONE, "nothing of one client's is in another's");
  assert.deepEqual(await db.rows("select (select count(*)::int from events where tenant_id = $1) as events, (select count(*)::int from approvals where tenant_id = $1) as approvals, (select max(updated_at) from properties where tenant_id = $1) as touched", [r.client.tenantId]), before);
  assert.equal((await r.s.call("GET", "/v1/property/pipeline", undefined, { as: null })).status, 401);
  assert.equal((await r.s.call("GET", "/v1/property/pipeline", undefined, { token: "not-the-token" })).status, 401);
  for (const route of ["/v1/property/pipeline/extra", `/v1/property/pipeline/${r.off[0].id}`]) assert.equal((await r.s.call("GET", route)).status, 404, route);
  assert.equal((await r.s.call("POST", "/v1/property/pipeline", {})).status, 404, "there is nothing to send it");
});

test("more houses in one place than are named: the count is of all of them, the newest are named", async () => {
  const r = await room(140);
  for (const lead of r.off.slice(0, PIPELINE_SHOWN + 7)) {
    r.s.clock.advance(1000);
    await r.post(`/v1/property/houses/${lead.id}/decision`, { decision: "interested" });
  }
  const stage = (await r.pipeline()).stages.find((s) => s.stage === "interested");
  assert.deepEqual([stage.count, stage.houses.length, stage.houses[0].id, stage.houses.at(-1).id], [PIPELINE_SHOWN + 7, PIPELINE_SHOWN, r.off[PIPELINE_SHOWN + 6].id, r.off[7].id]);
});
