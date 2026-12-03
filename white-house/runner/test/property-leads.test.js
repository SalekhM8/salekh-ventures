// Leads: thousands of rated houses beside the short list. Importing them (strictly, in pieces, under a version),
// reading them a page at a time with filters, counting them, and doing to a lead what a client does to a house.
// A real Postgres. Every address, figure and name here is a TEST FIXTURE: no house, owner or agent here is real.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fixtureLead, fixtureLeads, FIXTURE_LIST, openClientDb } from "./property-helpers.js";
import { listingKey, parseFilter, parseLeads } from "../dist/property/leads.js";

const db = openClientDb("leads");
before(() => db.setup());
after(() => db.close());

async function room(opts = {}) {
  const client = opts.client ?? (await db.newClient());
  const s = await db.serve(client, opts);
  const load = (leads, version = "leads-v1", extra = {}, o = { as: "owner" }) => s.call("POST", "/v1/property/leads/import", { version, leads, ...extra }, o);
  const list = async (query = "", o) => (await s.call("GET", `/v1/property/leads${query}`, undefined, o)).body;
  const counts = async (o) => (await s.call("GET", "/v1/property/leads/counts", undefined, o)).body.counts;
  const rows = () => db.rows("select * from properties where tenant_id = $1 order by lead_rank, address_key", [client.tenantId]);
  return { client, s, load, list, counts, rows };
}

test("the import is strict: an unknown field, a rating out of range, a person's details, or one bad lead among good ones, and nothing is stored", async () => {
  const r = await room();
  const good = fixtureLeads(5);
  const refused = async (leads, pattern, extra) => {
    const res = await r.load(leads, "leads-v1", extra);
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.match(res.body.reason, pattern);
  };
  await refused([...good, { ...fixtureLead(9), owner_name: "A. Fixture-Owner" }], /^lead 6: .*owner_name/);
  await refused([{ ...fixtureLead(0), phone: "07000 000000" }], /^lead 1: .*phone/);
  await refused([{ ...fixtureLead(0), sell_rating: 6 }], /^lead 1: sell_rating/);
  await refused([{ ...fixtureLead(0), profit_rating: 0 }], /^lead 1: profit_rating/);
  await refused([{ ...fixtureLead(0), profit_rating: 2.5 }], /^lead 1: profit_rating/);
  await refused([{ ...fixtureLead(0), next: "Knock on the door" }], /^lead 1: next/);
  await refused([{ ...fixtureLead(0), sell_basis: "x".repeat(401) }], /^lead 1: sell_basis/);
  await refused([{ ...fixtureLead(0), signs: Array.from({ length: 11 }, () => "A fixture sign.") }], /^lead 1: signs/);
  await refused([{ ...fixtureLead(0), a: "1 Fixture Lark Row" }], /comma and a postcode/);
  await refused([{ ...fixtureLead(0), pc: "ZZ9 9ZZ" }], /pc is not the postcode/);
  // A lead that is not for sale has no price and no listing; one that is for sale has no council-tax band.
  await refused([{ ...fixtureLead(0), price: 100000 }], /^lead 1: .*price/);
  await refused([{ ...fixtureLead(0), url: "https://listings.example.test/x" }], /^lead 1: .*url/);
  await refused([{ ...fixtureLead(6, { market: "on" }), band: "D" }], /^lead 1: .*band/);
  await refused([{ ...fixtureLead(6, { market: "on" }), url: "http://listings.example.test/plain" }], /^lead 1: url/);
  await refused([{ ...fixtureLead(6, { market: "on" }), price_kind: "its value today" }], /^lead 1: price_kind/);
  await refused([{ ...fixtureLead(6, { market: "on" }), price: 100000.5 }], /^lead 1: price/);
  // No person's contact details, even written into a sentence.
  await refused([{ ...fixtureLead(0), signs: ["Ring the owner on 07000 000000."] }], /must not carry an email address or a telephone number/);
  await refused([{ ...fixtureLead(0), profit_basis: "Write to owner@fixture-owner.example.test." }], /must not carry an email address or a telephone number/);
  await refused([fixtureLead(0), fixtureLead(0)], /^lead 2: the same address is in the list twice/);
  await refused(Array.from({ length: 2001 }, (_, i) => fixtureLead(i)), /at most 2,000 leads/);
  await refused([], /no leads in this call/);
  await refused(good, /takes version, leads and complete, and nothing else: ratings_note/, { ratings_note: "x" });
  assert.equal((await r.load(good, "")).status, 422);
  assert.equal((await r.load(good, "bad/version")).status, 422);
  assert.equal((await r.load(good, "leads-v1", { complete: "yes" })).status, 422);
  // The client does not load their own leads, and nobody does without the token.
  assert.deepEqual([(await r.load(good, "leads-v1", {}, { as: "client" })).status, (await r.load(good, "leads-v1", {}, { token: "wrong" })).status], [403, 401]);
  assert.deepEqual(await r.rows(), []);
  assert.equal((await db.rows("select count(*)::int as n from property_lead_imports where tenant_id = $1", [r.client.tenantId]))[0].n, 0);

  // The fields a checked lead may carry, on either kind, are accepted.
  const levels = [{ label: "Light works", per_m2: 300, works: 21000, max_price: 90000 }, { label: "Full works", per_m2: 700, works: 49000, max_price: 70000 }, { label: "Heavy works", per_m2: 1100, works: 77000, max_price: 50000 }];
  const rich = [
    { ...fixtureLead(0), worth_now: 110000, done_up_value: 160000, done_up_from: "4 sales on its street and 146 in the wider area", most_to_pay_levels: levels },
    { ...fixtureLead(6, { market: "on" }), price_kind: "auction guide", seen: ["A fixture kitchen, dated."], seen_note: "Seen on the agent's page, 1 December 2026.", most_to_pay: 90000, most_to_pay_levels: levels, done_up_value: 150000, cautions: ["A fixture caution."], why: ["A fixture reason."] },
  ];
  const stored = await r.load(rich);
  assert.deepEqual(stored.body, { imported: { version: "leads-v1", total: 2, added: 2, changed: 0, unchanged: 0, onMarket: 1, offMarket: 1, complete: false, dropped: null } });
  const kept = await r.rows();
  assert.deepEqual(kept.map((p) => [p.market, p.price, p.price_kind, p.sheet, p.list_version, p.lead_version, p.lead_rank, p.sell_rating, p.on_list]), [["off", null, null, null, null, "leads-v1", 1, 4, true], ["on", 106000, "asking", null, null, "leads-v1", 7, 5, true]]);
  assert.deepEqual(kept[0].lead, rich[0], "the lead is kept whole, as it was imported");
  // The event says how many, and never which.
  const events = await db.rows("select reason_code, summary, payload from events where tenant_id = $1 and reason_code like 'leads_%'", [r.client.tenantId]);
  assert.deepEqual(events.map((e) => [e.reason_code, e.summary]), [["leads_imported", "2 leads were imported"]]);
  assert.ok(!/Fixture|ZZ\d/.test(JSON.stringify(events)));
});

test("the checks on a call, without a database: what a lead must and must not be", () => {
  const ok = parseLeads({ version: "leads-v1", leads: fixtureLeads(14) });
  assert.equal(ok.ok, true);
  assert.deepEqual([ok.leads.length, ok.complete, ok.leads[0].key, ok.leads[6].market, ok.leads[6].price, ok.leads[0].price, ok.leads[0].council], [14, false, "1 fixture lark row zz11zz", "on", 106000, null, "Fixtureshire"]);
  assert.equal(parseLeads({ version: "leads-v1", complete: true }).ok, true, "a call may only mark the list complete");
  assert.equal(parseLeads([fixtureLead(0)]).ok, false, "a bare list has no version");
  // Two houses for sale printed with one address, each with its own listing link, are two leads; the same link twice is a mistake.
  const road = (i, url) => ({ ...fixtureLead(i, { market: "on" }), a: "Fixture Lark Row, ZZ1 1ZZ", pc: "ZZ1 1ZZ", num: "", url });
  assert.equal(parseLeads({ version: "v", leads: [road(0, "https://listings.example.test/a"), road(1, "https://listings.example.test/b")] }).ok, true);
  assert.equal(parseLeads({ version: "v", leads: [road(0, "https://listings.example.test/a"), road(1, "https://listings.example.test/a")] }).ok, false);
  assert.equal(parseLeads({ version: "v", leads: [road(0, null), road(1, "https://listings.example.test/b")] }).ok, false);
  assert.match(listingKey("fixture lark row zz11zz", "https://listings.example.test/b"), /^fixture lark row zz11zz listing [0-9a-f]{12}$/);
  // The filter: only the names and values it knows.
  assert.deepEqual(parseFilter({ market: "off", sell: "3", profit_is: "4", q: " Lark " }).filter, { market: "off", minSell: 3, minProfit: null, sellIs: null, profitIs: 4, council: null, next: null, q: "Lark", decided: null, onList: true, readyForLetter: false });
  for (const bad of [{ market: "sold" }, { sell: "6" }, { profit: "0" }, { next: "Knock" }, { decided: "maybe" }, { list: "gone" }, { owner: "x" }, { q: "x".repeat(81) }]) assert.equal(parseFilter(bad).ok, false, JSON.stringify(bad));
});

test("a later import updates the leads it names and adds new ones; nothing is deleted; a complete list takes the rest off the list, and they get no letter or email", async () => {
  const r = await room();
  const first = fixtureLeads(30);
  assert.deepEqual((await r.load(first)).body.imported, { version: "leads-v1", total: 30, added: 30, changed: 0, unchanged: 0, onMarket: 4, offMarket: 26, complete: false, dropped: null });
  // The same again changes nothing.
  assert.deepEqual((await r.load(first)).body.imported, { version: "leads-v1", total: 30, added: 0, changed: 0, unchanged: 30, onMarket: 4, offMarket: 26, complete: false, dropped: null });
  const before = await r.rows();
  const idOf = new Map(before.map((p) => [p.address_key, p.property_id]));

  // Version 2, in two calls: leads 0 to 9 again (one re-rated, one with a new price), and five new ones. Leads 10 to 29 are not named.
  const again = first.slice(0, 10).map((l, i) => (i === 0 ? { ...l, profit_rating: 1, profit_basis: "A changed fixture reason." } : i === 6 ? { ...l, price: 99000 } : l));
  assert.deepEqual((await r.load(again, "leads-v2")).body.imported, { version: "leads-v2", total: 10, added: 0, changed: 2, unchanged: 8, onMarket: 1, offMarket: 9, complete: false, dropped: null });
  // Until it is said to be complete, nothing has dropped off.
  assert.deepEqual([(await r.counts()).total, (await r.counts()).offList, (await r.counts()).version], [30, 0, { label: "leads-v2", complete: false, at: (await r.counts()).version.at }]);
  // Marking a version complete that named nothing, or that is not the newest, is refused, and that call stores nothing.
  assert.deepEqual([(await r.load([], "leads-v9", { complete: true })).body, (await r.load([], "leads-v1", { complete: true })).body], [{ reason: "no_leads_under_that_version" }, { reason: "not_the_newest_version" }]);
  assert.deepEqual((await r.load([fixtureLead(500)], "leads-v1", { complete: true })).body, { reason: "not_the_newest_version" });
  assert.equal((await r.rows()).length, 30, "the lead in the refused call was not kept");
  assert.equal((await r.load([], "leads-v2", { complete: true }, { as: "client" })).status, 403);
  const done = await r.load(fixtureLeads(5, 40), "leads-v2", { complete: true });
  assert.deepEqual(done.body.imported, { version: "leads-v2", total: 5, added: 5, changed: 0, unchanged: 0, onMarket: 1, offMarket: 4, complete: true, dropped: 20 });

  const after = await r.rows();
  assert.equal(after.length, 35, "nothing is deleted");
  for (const p of after) if (idOf.has(p.address_key)) assert.equal(p.property_id, idOf.get(p.address_key), "a lead keeps its row");
  assert.deepEqual([after.filter((p) => p.on_list).length, after.filter((p) => !p.on_list).length, after.filter((p) => !p.on_list).every((p) => p.lead_version === "leads-v1")], [15, 20, true]);
  const changed = after.find((p) => p.lead_rank === 1 && p.on_list);
  assert.deepEqual([changed.profit_rating, changed.lead.profit_basis, changed.lead_version], [1, "A changed fixture reason.", "leads-v2"]);
  assert.equal(after.find((p) => p.lead_rank === 7 && p.on_list).price, 99000);
  const counts = await r.counts();
  assert.deepEqual([counts.total, counts.offList, counts.version.label, counts.version.complete], [15, 20, "leads-v2", true]);
  assert.deepEqual((await db.rows("select version, leads, calls, dropped, completed_by from property_lead_imports where tenant_id = $1 order by started_at", [r.client.tenantId])),
    [{ version: "leads-v1", leads: 60, calls: 2, dropped: null, completed_by: null }, { version: "leads-v2", leads: 15, calls: 2, dropped: 20, completed_by: r.client.ownerId }]);

  // Kept and shown as such: the list leaves them out unless asked for them.
  assert.deepEqual([(await r.list()).total, (await r.list("?list=off")).total, (await r.list("?list=off")).leads.every((l) => l.onList === false)], [15, 20, true]);
  const gone = (await r.list("?list=off&market=off")).leads[0];
  const goneOn = (await r.list("?list=off&market=on")).leads[0];
  const shown = (await r.s.call("GET", `/v1/property/houses/${gone.id}`)).body.house;
  assert.deepEqual([shown.onList, shown.leadVersion, shown.sheet, shown.price], [false, "leads-v1", null, null]);
  // Excluded from outreach: no letter, no email. A decision and a viewing are still the client's to record.
  assert.deepEqual((await r.s.call("POST", `/v1/property/houses/${gone.id}/letters`, { toTheOwner: true })).body, { reason: "off_the_list" });
  assert.deepEqual((await r.s.call("POST", `/v1/property/houses/${goneOn.id}/messages`, { kind: "enquire", to: { email: "desk@fixture-agents.example.test" } })).body, { reason: "off_the_list" });
  assert.equal((await r.s.call("POST", `/v1/property/houses/${gone.id}/decision`, { decision: "interested" })).status, 200);
  assert.deepEqual((await db.rows("select count(*)::int as n from property_letters where tenant_id = $1", [r.client.tenantId]))[0].n + (await db.rows("select count(*)::int as n from property_messages where tenant_id = $1", [r.client.tenantId]))[0].n, 0);

  // Named again by a later list, a lead is back on it.
  assert.equal((await r.load([first[10]], "leads-v3")).body.imported.unchanged, 0);
  assert.deepEqual((await r.rows()).filter((p) => p.lead_rank === 11).map((p) => [p.on_list, p.lead_version]), [[true, "leads-v3"]]);
  // A letter that was waiting when its lead dropped off the list cannot be approved.
  const back = (await r.list("?q=11 Fixture")).leads[0];
  await r.s.call("POST", "/v1/property/templates/letter", { body: "Dear {{owner_name}},\n\nI am writing to ask whether you would consider selling {{address}}. A fixture line." });
  const letter = (await r.s.call("POST", `/v1/property/houses/${back.id}/letters`, { toTheOwner: true })).body.letter;
  assert.equal(letter.status, "waiting_for_you");
  assert.equal((await r.load([first[11]], "leads-v4", { complete: true })).body.imported.dropped, 16);
  assert.deepEqual((await r.s.call("POST", `/v1/property/letters/${letter.id}/decision`, { decision: "send", payloadHash: letter.payloadHash })).body, { reason: "off_the_list" });
  assert.equal((await db.rows("select count(*)::int as n from approvals where tenant_id = $1 and status = 'approved'", [r.client.tenantId]))[0].n, 0);
});

test("two houses for sale printed with one address are both kept, across calls and across versions, each as its own lead", async () => {
  const r = await room();
  const road = (i, url, price) => ({ ...fixtureLead(i, { market: "on" }), a: "Fixture Lark Row, ZZ1 1ZZ", pc: "ZZ1 1ZZ", num: "", url, price });
  const one = road(0, "https://listings.example.test/a", 100000);
  const two = road(1, "https://listings.example.test/b", 120000);
  // In one call, and then (the same version sent in pieces) in another.
  assert.deepEqual([(await r.load([one, two])).body.imported.added, (await r.load([two])).body.imported.unchanged, (await r.load([one])).body.imported.unchanged], [2, 1, 1]);
  const rows = await r.rows();
  assert.deepEqual(rows.map((p) => [p.address_key, p.listing_url, p.price]), [["fixture lark row zz11zz", one.url, 100000], [listingKey("fixture lark row zz11zz", two.url), two.url, 120000]]);
  // A later version, the other way round and with a price changed: each stays the lead it was.
  assert.deepEqual((await r.load([{ ...two, rank: 1, price: 115000 }, { ...one, rank: 2 }], "leads-v2", { complete: true })).body.imported, { version: "leads-v2", total: 2, added: 0, changed: 2, unchanged: 0, onMarket: 2, offMarket: 0, complete: true, dropped: 0 });
  const later = await r.rows();
  assert.deepEqual(later.map((p) => [p.property_id, p.listing_url, p.price, p.lead_rank]), [[rows[1].property_id, two.url, 115000, 1], [rows[0].property_id, one.url, 100000, 2]]);
  assert.equal((await r.counts()).total, 2);
});

test("reading: 50 to a page in rank order, at most 200; every filter; and the counts for the board", async () => {
  const r = await room();
  const leads = fixtureLeads(130);
  assert.equal((await r.load(leads)).status, 200);
  const first = await r.list();
  assert.deepEqual([first.total, first.page, first.per, first.pages, first.leads.length], [130, 1, 50, 3, 50]);
  assert.deepEqual(first.leads.map((l) => l.rank), Array.from({ length: 50 }, (_, i) => i + 1));
  assert.deepEqual(first.leads[0], { id: first.leads[0].id, address: "1 Fixture Lark Row", postcode: "ZZ1 1ZZ", market: "off", sellRating: 4, profitRating: 4, type: "terraced", floorArea: 70, price: null, priceKind: null, mostToPay: null, mostToPayLow: null, mostToPayHigh: null, doneUpValue: null, next: "Send a letter", rank: 1, onList: true, hasSheet: false, decision: null, open: [] });
  assert.deepEqual([first.leads[6].market, first.leads[6].price, first.leads[6].priceKind, first.leads[6].next], ["on", 106000, "asking", "Read the photos"]);
  const third = await r.list("?page=3");
  assert.deepEqual([third.leads.length, third.leads[0].rank, third.leads.at(-1).rank], [30, 101, 130]);
  assert.deepEqual([(await r.list("?page=4")).leads.length, (await r.list("?per=200")).leads.length, (await r.list("?per=7&page=2")).leads.map((l) => l.rank)], [0, 130, [8, 9, 10, 11, 12, 13, 14]]);
  for (const bad of ["?per=201", "?per=0", "?page=0", "?page=x", "?market=sold", "?sell=9", "?colour=red", "?next=Knock"]) assert.equal((await r.s.call("GET", `/v1/property/leads${bad}`)).status, 422, bad);

  // Each filter, against the same question asked of the file.
  const check = async (query, keep) => {
    const got = await r.list(`${query}${query.includes("?") ? "&" : "?"}per=200`);
    const want = leads.filter(keep);
    assert.deepEqual([got.total, got.leads.map((l) => l.rank)], [want.length, want.map((l) => l.rank)], query);
    assert.ok(want.length > 0 && want.length < leads.length, `${query} is a real filter`);
  };
  await check("?market=on", (l) => l.market === "on");
  await check("?market=off", (l) => l.market === "off");
  await check("?sell=3", (l) => l.sell_rating >= 3);
  await check("?profit=3", (l) => l.profit_rating >= 3);
  await check("?sell=4&profit=4", (l) => l.sell_rating >= 4 && l.profit_rating >= 4);
  await check("?sell_is=3&profit_is=3&market=off", (l) => l.market === "off" && l.sell_rating === 3 && l.profit_rating === 3);
  await check("?council=Fixture%20Vale", (l) => l.council === "Fixture Vale");
  await check("?next=Hold", (l) => l.next === "Hold");
  await check("?next=Read%20the%20photos", (l) => l.next === "Read the photos");
  await check("?q=heron", (l) => / Heron /.test(l.a));
  await check("?q=12%20Fixture", (l) => /^12 Fixture|^112 Fixture/.test(l.a));
  await check("?q=ZZ3%203ZZ", (l) => l.pc === "ZZ3 3ZZ");
  await check("?q=zz33zz", (l) => l.pc === "ZZ3 3ZZ");
  await check("?market=off&sell=3&next=Send%20a%20letter&q=lark", (l) => l.market === "off" && l.sell_rating >= 3 && l.next === "Send a letter" && / Lark /.test(l.a));
  assert.equal((await r.list("?q=nowhere")).total, 0);
  assert.equal((await r.list("?q=%25")).total, 130, "a search of punctuation alone is no search");

  // Whether the client has decided.
  const [a, b, c] = first.leads;
  const decide = (lead, body, o) => r.s.call("POST", `/v1/property/houses/${lead.id}/decision`, body, o);
  assert.equal((await decide(a, { decision: "interested" })).status, 200);
  assert.equal((await decide(b, { decision: "pass", reason: "A fixture reason to pass." })).status, 200);
  assert.equal((await decide(c, { decision: "pass", reason: "A fixture reason." })).status, 200);
  r.s.clock.advance(60_000);
  assert.equal((await decide(c, { decision: "interested" })).status, 200, "the latest decision is the one that counts");
  assert.deepEqual([(await r.list("?decided=interested")).leads.map((l) => l.rank), (await r.list("?decided=pass")).leads.map((l) => [l.rank, l.decision]), (await r.list("?decided=undecided")).total], [[1, 3], [[2, "pass"]], 127]);

  // The counts: every market, likely-to-sell rating and profit rating that has a lead, and the next steps.
  const counts = await r.counts();
  const cell = new Map();
  for (const l of leads) cell.set(`${l.market}|${l.sell_rating}|${l.profit_rating}`, (cell.get(`${l.market}|${l.sell_rating}|${l.profit_rating}`) ?? 0) + 1);
  assert.deepEqual(new Map(counts.cells.map((x) => [`${x.market}|${x.sell}|${x.profit}`, x.n])), cell);
  assert.deepEqual([counts.total, counts.markets, counts.offList], [130, { on: leads.filter((l) => l.market === "on").length, off: leads.filter((l) => l.market === "off").length }, 0]);
  assert.deepEqual(counts.next, ["Read the photos", "Send a letter", "Hold"].map((next) => ({ next, n: leads.filter((l) => l.next === next).length })));
  assert.deepEqual(counts.councils, ["Fixture Vale", "Fixtureshire", "Fixtureton"].map((council) => ({ council, n: leads.filter((l) => l.council === council).length })));
  assert.equal(counts.cells.reduce((sum, x) => sum + x.n, 0), 130);
  // A viewer reads; nobody reads without being signed in as a member.
  assert.equal((await r.s.call("GET", "/v1/property/leads", undefined, { as: null })).status, 401);
});

test("another tenant cannot see or change a lead: not by the API, and not in the database", async () => {
  const mine = await room();
  const theirs = await room();
  await mine.load(fixtureLeads(20));
  await theirs.load(fixtureLeads(3));
  const lead = (await mine.list()).leads[0];
  const forSale = (await mine.list("?market=on")).leads[0];
  // The other tenant's runner, and the other tenant's members, find nothing of it.
  assert.deepEqual([(await theirs.list()).total, (await theirs.counts()).total, (await theirs.list("?per=200")).leads.some((l) => l.id === lead.id)], [3, 3, false]);
  assert.equal((await theirs.s.call("GET", `/v1/property/houses/${lead.id}`)).status, 404);
  assert.equal((await theirs.s.call("POST", `/v1/property/houses/${lead.id}/decision`, { decision: "pass", reason: "Not theirs to pass on." })).status, 404);
  assert.equal((await theirs.s.call("POST", `/v1/property/houses/${lead.id}/viewings`, { at: "2026-12-05T10:30:00Z", how: "owner" })).status, 404);
  assert.equal((await theirs.s.call("POST", `/v1/property/houses/${lead.id}/letters`, { toTheOwner: true })).status, 404);
  assert.equal((await theirs.s.call("POST", `/v1/property/houses/${forSale.id}/messages`, { kind: "enquire" })).status, 404);
  // A member of one tenant is nobody on the other's runner.
  assert.equal((await mine.s.call("GET", "/v1/property/leads", undefined, { as: theirs.client.clientId })).status, 401);
  // The same addresses loaded by the other tenant are the other tenant's own rows.
  assert.equal((await db.rows("select count(distinct tenant_id)::int as n from properties where address_key = '1 fixture lark row zz11zz' and tenant_id = any ($1::uuid[])", [[mine.client.tenantId, theirs.client.tenantId]]))[0].n, 2);
  // A complete list on one side takes nothing off the other's.
  assert.equal((await theirs.load([fixtureLead(0)], "leads-v2", { complete: true })).body.imported.dropped, 2);
  assert.deepEqual([(await mine.counts()).total, (await mine.counts()).offList], [20, 0]);
  // In the database itself: each login sees its own tenant's rows and cannot write another's.
  const asTenant = (tenantId, sql, params = []) => mine.client.gatewayDb.tx(tenantId, (t) => t.query(sql, params));
  assert.deepEqual([(await asTenant(theirs.client.tenantId, "select count(*)::int as n from properties")).rows[0].n, (await asTenant(mine.client.tenantId, "select count(*)::int as n from properties")).rows[0].n], [3, 20]);
  assert.equal((await asTenant(theirs.client.tenantId, "update properties set on_list = false where property_id = $1", [lead.id])).rowCount, 0);
  await assert.rejects(asTenant(theirs.client.tenantId, "insert into property_lead_imports (tenant_id, business_id, version) values ($1, $2, 'x')", [mine.client.tenantId, mine.client.businessId]), /row-level security/);
  await assert.rejects(asTenant(mine.client.tenantId, "delete from properties where property_id = $1", [lead.id]), /permission denied/);
  await assert.rejects(mine.client.uiDb.tx(mine.client.tenantId, (t) => t.query("update properties set on_list = false where property_id = $1", [lead.id])), /permission denied/);
  assert.equal((await mine.list()).leads[0].onList, true);
});

test("a lead takes what a house takes: interested or pass with a reason, a viewing, and an email to the agent when the list gives the agent's page", async () => {
  const r = await room();
  await r.load([...fixtureLeads(14), { ...fixtureLead(20, { market: "on" }), a: "Fixture Wren Row, ZZ2 2ZZ", pc: "ZZ2 2ZZ", num: "", url: null }]);
  const all = (await r.list()).leads;
  const [off, off2] = all.filter((l) => l.market === "off");
  const on = all.find((l) => l.market === "on" && l.rank === 7);
  const noLink = all.find((l) => l.rank === 21);
  const post = (route, body, o) => r.s.call("POST", `/v1/property/houses/${route}`, body, o);

  // Opening a lead: the same route as a house, with the lead whole and no sheet.
  const opened = (await r.s.call("GET", `/v1/property/houses/${off.id}`)).body;
  assert.deepEqual([opened.house.sheet, opened.house.price, opened.house.priceKind, opened.house.listVersion, opened.house.leadVersion, opened.house.onList], [null, null, null, null, "leads-v1", true]);
  assert.deepEqual([opened.house.lead.sell_basis, opened.house.lead.signs, opened.house.lead.next], ["A fixture reason for the likely-to-sell rating.", ["A fixture sign."], "Send a letter"]);
  assert.deepEqual([opened.decisions, opened.messages, opened.letters, opened.house.viewings], [[], [], [], []]);
  // The short list is still only the houses with a sheet: here, none.
  assert.deepEqual((await r.s.call("GET", "/v1/property/houses")).body.houses, []);

  // The decision is the client's alone, a pass needs its reason, and both are on the record in the client's name.
  assert.equal((await post(`${off.id}/decision`, { decision: "interested" }, { as: "owner" })).status, 403);
  assert.equal((await post(`${off.id}/decision`, { decision: "pass" })).status, 422);
  assert.equal((await post(`${off.id}/decision`, { decision: "interested" })).status, 200);
  r.s.clock.advance(60_000);
  assert.equal((await post(`${off2.id}/decision`, { decision: "pass", reason: "A fixture reason to pass." })).status, 200);
  assert.deepEqual((await db.rows("select decision, reason, member_id from property_decisions where tenant_id = $1 order by created_at", [r.client.tenantId])), [
    { decision: "interested", reason: null, member_id: r.client.clientId }, { decision: "pass", reason: "A fixture reason to pass.", member_id: r.client.clientId }]);
  assert.deepEqual((await r.s.call("GET", "/v1/property/decisions", undefined, { as: "owner" })).body.decisions.map((d) => [d.address, d.decision, d.listVersion]), [["2 Fixture Wren Row", "pass", "leads-v1"], ["1 Fixture Lark Row", "interested", "leads-v1"]]);

  // A viewing: a record, by the client or the owner; a lead passed on gets none; nothing about a person.
  const viewing = await post(`${off.id}/viewings`, { at: "2026-12-05T10:30:00Z", how: "owner" });
  assert.deepEqual([viewing.status, viewing.body.viewing.status, viewing.body.viewing.how], [200, "booked", "owner"]);
  assert.equal((await post(`${on.id}/viewings`, { at: "2026-12-06T10:30:00Z", how: "agent" }, { as: "owner" })).status, 200);
  assert.deepEqual((await post(`${off2.id}/viewings`, { at: "2026-12-05T10:30:00Z", how: "owner" })).body, { reason: "house_passed" });
  assert.equal((await post(`${off.id}/viewings`, { at: "2026-12-07T10:30:00Z", how: "owner", name: "A. Fixture-Owner" })).status, 422);
  assert.deepEqual((await r.s.call("GET", `/v1/property/houses/${off.id}`)).body.house.viewings.map((v) => v.status), ["booked"]);

  // An email to the agent: an enquiry or a viewing request, to an address a person typed, with the client's yes.
  assert.deepEqual((await post(`${off.id}/messages`, { kind: "enquire" })).body, { reason: "not_on_the_market" });
  assert.deepEqual((await post(`${noLink.id}/messages`, { kind: "enquire", to: { email: "desk@fixture-agents.example.test" } })).body, { reason: "no_listing_link" });
  assert.deepEqual((await post(`${on.id}/messages`, { kind: "offer", to: { email: "desk@fixture-agents.example.test" }, offerAmount: 90000 })).body, { reason: "offer_needs_a_sheet" });
  const held = (await post(`${on.id}/messages`, { kind: "enquire" })).body;
  assert.deepEqual([held.message.status, held.held], ["draft", "no_recipient"], "no agent is ever looked up");
  const enquiry = (await post(`${on.id}/messages`, { kind: "enquire", to: { name: "Fixture Agents", email: "desk@fixture-agents.example.test" } })).body;
  assert.deepEqual([enquiry.message.status, enquiry.held], ["waiting_for_you", null]);
  assert.match(enquiry.message.body, /I am interested in 7 Fixture Siskin Row, ZZ7 7ZZ/);
  const yes = await r.s.call("POST", `/v1/property/messages/${enquiry.message.id}/decision`, { decision: "send", payloadHash: enquiry.message.payloadHash });
  assert.deepEqual(yes.body, { status: "approved_not_sent", reason: "dry_run", note: "Dry run: this would have been sent from your mailbox. Nothing was sent." });
  const request = (await post(`${on.id}/messages`, { kind: "viewing" })).body;
  assert.deepEqual([request.message.to.email, request.held], ["desk@fixture-agents.example.test", "fails_checks"], "the agent typed once is kept; the part only the client knows is still to write");
  // The list shows what is in hand for each lead.
  const now = (await r.list()).leads;
  assert.deepEqual([now.find((l) => l.id === on.id).open, now.find((l) => l.id === off.id).decision, now.find((l) => l.id === off2.id).decision], [[{ type: "email", kind: "viewing", status: "draft" }], "interested", "pass"]);
  assert.equal((await db.rows("select count(*)::int as n from actions where tenant_id = $1", [r.client.tenantId]))[0].n, 0, "dry run: nothing was sent");
});

test("the short list and its sheets are untouched by the leads; a house on both is one row, with its sheet and its lead", async () => {
  const r = await room();
  const { houses } = await db.withHouses(r.s);
  const offHouse = houses.find((h) => h.market === "off");
  const onHouse = houses.find((h) => h.market === "on");
  // The leads list names two of the short list's houses (one of them now for sale no longer) and twelve others.
  const leads = [
    { ...fixtureLead(0), a: `${offHouse.address}, ${offHouse.postcode}`, pc: offHouse.postcode },
    { ...fixtureLead(1), a: `${onHouse.address}, ${onHouse.postcode}`, pc: onHouse.postcode },
    ...fixtureLeads(12, 2),
  ];
  assert.deepEqual((await r.load(leads, "leads-v1", { complete: true })).body.imported, { version: "leads-v1", total: 14, added: 12, changed: 2, unchanged: 0, onMarket: 2, offMarket: 12, complete: true, dropped: 0 });
  const after = (await r.s.call("GET", "/v1/property/houses")).body.houses;
  assert.deepEqual(after.map((h) => h.id), houses.map((h) => h.id), "the short list is the same houses in the same order");
  assert.equal(after.length, FIXTURE_LIST.length);
  assert.deepEqual(after.find((h) => h.id === offHouse.id).sheet, offHouse.sheet);
  const both = (await r.s.call("GET", `/v1/property/houses/${offHouse.id}`)).body.house;
  assert.deepEqual([both.lead.rank, both.price, both.priceKind, both.listVersion, both.leadVersion], [1, offHouse.price, "its value today", "fixture-v1", "leads-v1"]);
  // The newest list says whether a house is for sale: this one has left the market, so it has no listing and no agent, and its sheet still shows the price it was worked at.
  const left = (await r.s.call("GET", `/v1/property/houses/${onHouse.id}`)).body.house;
  assert.deepEqual([left.market, left.listingUrl, left.agent, left.price, left.priceKind, left.sheet.price], ["off", null, null, onHouse.price, "asking", onHouse.price]);
  const listed = (await r.list("?per=200")).leads;
  assert.deepEqual([listed.length, listed[0].id, listed[0].hasSheet, listed[2].hasSheet], [14, offHouse.id, true, false]);
  // A house that is on the short list only is not a lead, and a complete leads list does not take it off anything.
  assert.deepEqual((await db.rows("select count(*)::int as n from properties where tenant_id = $1 and lead is null and on_list", [r.client.tenantId]))[0].n, FIXTURE_LIST.length - 2);
  // Loading the short list again leaves the leads as they are.
  assert.deepEqual((await r.s.call("POST", "/v1/property/import?version=fixture-v2", FIXTURE_LIST, { as: "owner" })).body.imported, { total: 18, added: 0, changed: 1, unchanged: 17, onMarket: 8, offMarket: 10 });
  assert.deepEqual([(await r.counts()).total, (await r.s.call("GET", `/v1/property/houses/${onHouse.id}`)).body.house.market], [14, "on"]);
});
