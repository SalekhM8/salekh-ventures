// The script that loads a leads file into a client's runner (npm run import-leads): 2,000 at a time under one
// version, then marked complete, then the runner's counts held against the file. A real Postgres and a real server.
// Every address and figure here is a TEST FIXTURE.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { CLIENT_TOKEN, fixtureLeads, openClientDb } from "./property-helpers.js";
import { checkTarget, importLeadsFile } from "../dist/import-leads.js";

const db = openClientDb("leadscript");
before(() => db.setup());
after(() => db.close());

const fileOf = (leads) => { const file = path.join(mkdtempSync(path.join(tmpdir(), "wh-leads-")), "leads.json"); writeFileSync(file, JSON.stringify(leads)); return file; };

test("it sends nothing anywhere but this machine unless told to, and then only over https", () => {
  for (const url of ["http://127.0.0.1:8080", "http://localhost:8080/", "http://[::1]:8080", "https://localhost"]) assert.equal(checkTarget(url, false).ok, true, url);
  assert.deepEqual(checkTarget("http://127.0.0.1:8080/", false), { ok: true, base: "http://127.0.0.1:8080" });
  for (const url of ["https://runner.example.test", "http://runner.example.test", "https://127.0.0.1.example.test", "http://10.0.0.5:8080"]) {
    const refused = checkTarget(url, false);
    assert.deepEqual([refused.ok, /not this machine\. Nothing was sent/.test(refused.reason)], [false, true], url);
  }
  assert.deepEqual(checkTarget("https://runner.example.test", true), { ok: true, base: "https://runner.example.test" });
  assert.match(checkTarget("http://runner.example.test", true).reason, /only ever reached over https/);
  for (const url of ["runner.example.test", "ftp://127.0.0.1", "http://127.0.0.1:8080/v1", "http://user:pw@127.0.0.1:8080", "http://127.0.0.1:8080?x=1"]) assert.equal(checkTarget(url, true).ok, false, url);
});

test("a file of leads is loaded in pieces of 2,000, marked complete, and the runner's counts are the file's", async () => {
  const client = await db.newClient();
  const s = await db.serve(client);
  const leads = fixtureLeads(4300);
  const calls = [];
  const counting = (url, init) => { calls.push({ url: String(url), method: init?.method ?? "GET", leads: init?.body ? (JSON.parse(init.body).leads?.length ?? 0) : null, complete: init?.body ? JSON.parse(init.body).complete === true : null }); return fetch(url, init); };
  const run = (over = {}) => importLeadsFile({ file: fileOf(leads), version: "leads-v1", url: s.base, token: CLIENT_TOKEN, member: client.ownerId, fetchImpl: counting, ...over });
  // Refused before anything is read or sent.
  await assert.rejects(run({ url: "https://runner.example.test" }), /not this machine/);
  await assert.rejects(run({ token: "" }), /WH_API_TOKEN is not set/);
  assert.deepEqual(calls, []);
  // The wrong token, or a member who is not the owner: the runner refuses, and nothing is stored.
  await assert.rejects(run({ token: "wrong" }), /leads 1 to 2000: the runner answered 401/);
  await assert.rejects(run({ member: client.clientId }), /leads 1 to 2000: the runner answered 403: not_permitted/);
  assert.equal((await db.rows("select count(*)::int as n from properties where tenant_id = $1", [client.tenantId]))[0].n, 0);
  calls.length = 0;

  const done = await run();
  assert.deepEqual([done.leads, done.calls, done.added, done.changed, done.unchanged, done.dropped, done.matches, done.differences], [4300, 3, 4300, 0, 0, 0, true, []]);
  assert.deepEqual(calls.map((c) => [c.method, new URL(c.url).pathname, c.leads, c.complete]), [
    ["POST", "/v1/property/leads/import", 2000, false], ["POST", "/v1/property/leads/import", 2000, false], ["POST", "/v1/property/leads/import", 300, false],
    ["POST", "/v1/property/leads/import", 0, true], ["GET", "/v1/property/leads/counts", null, null],
  ]);
  assert.equal(done.counts.total, 4300);
  const cell = (market, sell, profit) => leads.filter((l) => l.market === market && l.sell_rating === sell && l.profit_rating === profit).length;
  for (const c of done.counts.cells) assert.equal(c.n, cell(c.market, c.sell, c.profit));
  // A later, shorter file under a new version: what it no longer names drops off the list, and the counts are the new file's.
  const shorter = leads.slice(0, 2500);
  const second = await run({ file: fileOf(shorter), version: "leads-v2" });
  assert.deepEqual([second.calls, second.added, second.unchanged, second.dropped, second.matches, second.counts.total, second.counts.offList], [2, 0, 2500, 1800, true, 2500, 1800]);
  // Without marking it complete nothing drops off, and the file's leads are all there.
  const third = await run({ version: "leads-v3", complete: false });
  assert.deepEqual([third.dropped, third.matches, third.counts.total, third.counts.offList], [null, true, 4300, 0]);
  // A file with a lead the runner refuses: the runner says which place and which field, and the list is not marked complete.
  const bad = [...leads.slice(0, 2100), { ...leads[2100], sell_rating: 9 }];
  await assert.rejects(run({ file: fileOf(bad), version: "leads-v4" }), /leads 2001 to 2101: the runner answered 422: lead 101: sell_rating.*none was marked complete/s);
  assert.deepEqual((await db.rows("select version, completed_at is not null as complete from property_lead_imports where tenant_id = $1 order by seq", [client.tenantId])).map((v) => [v.version, v.complete]), [["leads-v1", true], ["leads-v2", true], ["leads-v3", false], ["leads-v4", false]]);
  await assert.rejects(run({ file: fileOf({ houses: [] }) }), /not a list of leads/);
});
