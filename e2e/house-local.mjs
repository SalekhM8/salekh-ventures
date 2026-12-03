// A local end-to-end run of the first client's path. Nothing here leaves this machine.
//
//   two real runners (the owner's house, and a client's) on two throwaway databases, plus the site (a production
//   build, `next start`), all on 127.0.0.1. A made-up client signs up, is pending, is approved by the owner onto the
//   client's tenant, and uses their room in DRY RUN: the fixture list is loaded, houses are marked, an email and a
//   letter are drafted and approved. Throughout, the client's session is shown to reach nothing of the owner's.
//
// Run from the repository root, after `npm run build` in white-house/runner, `npm run test:house` (which compiles
// the site's own sign-in code this script uses to make links) and `npx next build`:
//
//   DATABASE_URL=postgres://<superuser of a server you can throw away> node e2e/house-local.mjs [screenshot dir]
//
// The leads are loaded by the runner's own script (npm run import-leads), 2,000 at a time. They are made-up ones
// unless E2E_LEADS_FILE names a real leads file, which is then loaded WHOLE into the throwaway database and the
// runner's counts are held against the file (and against E2E_LEADS_SUMMARY, the list maker's own summary, if given).
// A real file's addresses are in the screenshots: keep those out of the repository.
//
// Hold: E2E_HOLD=<file> runs everything, then keeps the runners and the site up and writes the site's address and a
// sign-in link for the made-up client to that file. Stop the process to end it.
//
// Show: E2E_SHOW=<file> with E2E_LEADS_FILE=<a real leads file> is for showing the room to a person. It sets up the
// databases, the runners and the site, signs the made-up client up and in, loads ONLY that leads file (no fixture
// houses, no decisions, no emails, letters or viewings: nothing made up is put in the room), and then holds as above.
// E2E_ROOM_AREA is the small word beside the wordmark ("North West"): the owner sets it through the site, as for a
// real room. Without it nothing is shown there. E2E_CLIENT_NAME is the name under a letter ("E2E Client" without it).
// E2E_CLIENT_SLUG is the tenant's own name, which no screen shows. E2E_LEADS_VERSION names the list ("e2e-leads-v1").
// The room holds no reply, no note and nothing else that a person did not put there.
// While it holds, `kill -USR2 <pid>` (the pid is in the file) starts the site again, to pick up a new `next build`.
//
// The one thing it cannot do is receive an email. Where the site would email a sign-in link, the link is made here
// with the same code and the same (made-up) secret, and then opened on the real site.
// EVERY NAME, ADDRESS, TOKEN AND SECRET HERE IS MADE UP FOR THE RUN.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createServer as netServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "../white-house/runner/node_modules/pg/lib/index.js";
import { bootstrap } from "../white-house/runner/dist/bootstrap.js";
import { fixtureLeads } from "../white-house/runner/test/property-helpers.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const RUNNER = path.join(ROOT, "white-house/runner");
const SHOTS = process.argv[2] ? path.resolve(process.argv[2]) : null;
const SHOW = process.env.E2E_SHOW ? path.resolve(process.env.E2E_SHOW) : null;
if (SHOW && !process.env.E2E_LEADS_FILE) throw new Error("E2E_SHOW needs E2E_LEADS_FILE: the real leads file to show. Nothing made up is loaded in its place.");
const CLIENT_SLUG = process.env.E2E_CLIENT_SLUG ?? "e2e-client";
const CLIENT_NAME = process.env.E2E_CLIENT_NAME ?? "E2E Client";
if (!/^[a-z][a-z0-9-]{1,30}$/.test(CLIENT_SLUG) || CLIENT_SLUG === "e2e-owner") throw new Error("E2E_CLIENT_SLUG must be lower case letters, digits and hyphens.");
const LEADS_VERSION = process.env.E2E_LEADS_VERSION ?? "e2e-leads-v1";
const ROOM_AREA = process.env.E2E_ROOM_AREA?.trim() || null;
const require = createRequire(import.meta.url);
const lib = (name) => require(path.join(ROOT, ".house-test", `${name}.js`));
const { makeSession, checkLinkToken } = lib("houseAuth");
const { planSignIn, createLinkLimiter } = lib("houseSignIn");
const { createHouseAccounts } = lib("houseAccounts");

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set: a superuser on a Postgres server you can throw away.");
const adminUrl = (database) => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${database}`; return u.toString(); };
const asAdmin = async (database, fn) => { const c = new pg.Client({ connectionString: adminUrl(database) }); await c.connect(); try { return await fn(c); } finally { await c.end(); } };
const freePort = () => new Promise((resolve) => { const s = netServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

const OWNER = { database: "wh_e2e_owner", prefix: "wh_e2eowner", slug: "e2e-owner", tenantId: randomUUID(), token: `e2e-owner-token-${"a".repeat(24)}`, passwords: { agent: "e2e-owner-agent-pw-01", gateway: "e2e-owner-gateway-pw-02", ui: "e2e-owner-ui-pw-0003" } };
const CLIENT = { database: "wh_e2e_client", prefix: "wh_e2eclient", slug: CLIENT_SLUG, tenantId: randomUUID(), token: `e2e-client-token-${"b".repeat(24)}`, passwords: { agent: "e2e-client-agent-pw-04", gateway: "e2e-client-gateway-pw-05", ui: "e2e-client-ui-pw-006" } };
const OPERATOR = "operator@e2e-operator.example.test";
const NEWCOMER = "newcomer@e2e-client.example.test";
const SECRET = `e2e-session-secret-${"c".repeat(24)}`;
const children = [];
const steps = [];
const step = (line) => { steps.push(line); console.log(`ok  ${line}`); };
// Stopping this process stops what it started: the two runners and the site. (The databases are left for the next run to drop.)
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { for (const child of children) { child.removeAllListeners("exit"); child.kill("SIGTERM"); } process.exit(130); });

const drop = (side) => asAdmin("postgres", async (c) => {
  await c.query(`drop database if exists ${side.database} with (force)`);
  for (const role of ["agent", "gateway", "ui"]) await c.query(`drop role if exists ${side.prefix}_${role}`);
});

function start(command, args, env, cwd, ready) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    const lines = [];
    const take = (chunk) => { for (const l of String(chunk).split("\n").filter(Boolean)) lines.push(l); if (lines.some((l) => ready.test(l))) resolve({ child, lines }); };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("exit", (code) => reject(new Error(`${path.basename(args[0] ?? command)} stopped (${code}):\n${lines.slice(-12).join("\n")}`)));
  });
}
const runnerEnv = (side, port, extra) => {
  const server = new URL(process.env.DATABASE_URL);
  return {
    PATH: process.env.PATH ?? "", HOST: "127.0.0.1", PORT: String(port), DATABASE_HOST: server.hostname, DATABASE_PORT: server.port || "5432", DATABASE_NAME: side.database,
    WH_DB_ROLE_PREFIX: side.prefix, WH_DB_PASSWORD_AGENT: side.passwords.agent, WH_DB_PASSWORD_GATEWAY: side.passwords.gateway, WH_DB_PASSWORD_UI: side.passwords.ui,
    WH_TENANT_ID: side.tenantId, WH_API_TOKEN: side.token, ...extra,
  };
};

async function main() {
  for (const needed of [path.join(RUNNER, "dist/index.js"), path.join(ROOT, ".house-test/houseAuth.js"), path.join(ROOT, ".next/BUILD_ID")]) {
    if (!existsSync(needed)) throw new Error(`not built: ${path.relative(ROOT, needed)} (see the top of this file)`);
  }
  await drop(OWNER); await drop(CLIENT);
  for (const side of [OWNER, CLIENT]) await asAdmin("postgres", (c) => c.query(`create database ${side.database}`));
  const base = { ownerName: "E2E Operator", ownerEmail: OPERATOR };
  await bootstrap({ adminUrl: adminUrl(OWNER.database), passwords: OWNER.passwords, rolePrefix: OWNER.prefix, tenantId: OWNER.tenantId, tenantSlug: OWNER.slug, tenantName: "E2E Owner", lockDatabase: true, ...base });
  const made = await bootstrap({ adminUrl: adminUrl(CLIENT.database), passwords: CLIENT.passwords, rolePrefix: CLIENT.prefix, tenantId: CLIENT.tenantId, tenantSlug: CLIENT.slug, tenantName: CLIENT_NAME, profile: "property-client", clientName: CLIENT_NAME, clientEmail: NEWCOMER, ...base });
  const ownersOwnId = (await asAdmin(OWNER.database, (c) => c.query("select member_id from members where role = 'owner'"))).rows[0].member_id;
  step(`two databases set up; the client's start names its members (owner ${made.members.owner.slice(0, 8)}…, client ${made.members.client.slice(0, 8)}…)`);

  const [ownerPort, clientPort, sitePort, shotPort] = [await freePort(), await freePort(), await freePort(), await freePort()];
  const listening = /listening on 127\.0\.0\.1:\d+ \(API v1 on\)/;
  await start(process.execPath, ["dist/index.js"], runnerEnv(OWNER, ownerPort, { WH_ROLE: "standby", DIRECT_READ: "off", WH_USD_TO_GBP: "0.8" }), RUNNER, listening);
  const clientRunner = await start(process.execPath, ["dist/index.js"], runnerEnv(CLIENT, clientPort, {
    // Started where nothing of the owner's sits beside it, as in the client's image (it refuses to start otherwise).
    WH_ROOT: mkdtempSync(path.join(tmpdir(), "wh-client-root-")),
    WH_TENANT_PROFILE: "property-client", WH_REQUIRE_MEMBER: "1", WH_TENANT_SLUG: CLIENT.slug, WH_TENANT_NAME: CLIENT_NAME, WH_CLIENT_NAME: CLIENT_NAME, WH_CLIENT_EMAIL: NEWCOMER,
  }), RUNNER, listening);
  assert.ok(clientRunner.lines.some((l) => l.startsWith("property: DRY RUN")));
  const siteEnv = {
    PATH: process.env.PATH ?? "", NODE_ENV: "production", HOUSE_SESSION_SECRET: SECRET, HOUSE_OWNER_TENANT: OWNER.slug,
    HOUSE_MEMBERS: JSON.stringify([{ email: OPERATOR, tenant: OWNER.slug, member: ownersOwnId, role: "owner" }, { email: OPERATOR, tenant: CLIENT.slug, member: made.members.owner, role: "owner" }]),
    WH_RUNNER_URL: `http://127.0.0.1:${ownerPort}`, WH_API_TOKEN: OWNER.token,
    [`WH_RUNNER_URL_${CLIENT.slug.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`]: `http://127.0.0.1:${clientPort}`, [`WH_API_TOKEN_${CLIENT.slug.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`]: CLIENT.token,
  };
  const startSite = () => start(process.execPath, [require.resolve("next/dist/bin/next", { paths: [ROOT] }), "start", "-p", String(sitePort), "-H", "127.0.0.1"], siteEnv, ROOT, /Ready in|started server|Local:/i);
  let site = await startSite();
  const SITE = `http://127.0.0.1:${sitePort}`;
  step("the owner's runner (standby), the client's runner (dry run) and the site are up, each with only its own variables");

  // ---- talking to the site as a browser would ----
  const http = async (cookie, method, route, body) => {
    const res = await fetch(`${SITE}${route}`, {
      method, redirect: "manual",
      headers: { ...(cookie ? { cookie: `wh_session=${cookie}` } : {}), ...(method === "POST" ? { origin: SITE, "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const buffer = Buffer.from(await res.arrayBuffer());
    let json = null;
    try { json = JSON.parse(buffer.toString("utf8")); } catch { /* not JSON */ }
    return { status: res.status, json, text: buffer.toString("utf8"), buffer, location: res.headers.get("location"), setCookie: res.headers.get("set-cookie") };
  };
  const api = (cookie, method, route, body) => http(cookie, method, `/api/house/${route}`, body);
  const env = siteEnv;
  const accounts = createHouseAccounts(env, fetch);
  const limiter = createLinkLimiter();
  let clock = Date.now();
  /** What the sign-in page does, without the email: plan the link with the site's own code, then open it on the site. */
  const signIn = async (email, name) => {
    clock += 61_000;
    const plan = await planSignIn({ email, name }, { env, now: clock, limiter, site: SITE, accounts });
    if (!plan) return null;
    const opened = await http(null, "GET", new URL(plan.link).pathname + new URL(plan.link).search);
    const cookie = /wh_session=([^;]+)/.exec(opened.setCookie ?? "")?.[1] ?? null;
    return { role: plan.role, cookie, landed: opened.location, identity: checkLinkToken(new URL(plan.link).searchParams.get("t"), { env }) };
  };

  // 1. Nobody signed in.
  assert.equal((await http(null, "GET", "/house/property")).status, 307);
  assert.equal((await api(null, "GET", "v1/property/houses")).status, 401);
  assert.match((await http(null, "GET", "/house/sign-in")).text, /Email me a sign-in link/);
  step("signed out: the room redirects to sign-in and the proxy answers 401");

  // 2. A new person signs up: pending, sees the holding page, reaches nothing.
  const pending = await signIn(NEWCOMER, CLIENT_NAME);
  assert.deepEqual([pending.role, new URL(pending.landed).pathname], ["pending", "/house/pending"]);
  assert.match((await http(pending.cookie, "GET", "/house/pending")).text, /Your account is being set up/);
  for (const page of ["/house/property", "/house"]) assert.equal(new URL((await http(pending.cookie, "GET", page)).location, SITE).pathname, "/house/pending");
  for (const route of ["v1/property/houses", "v1/house", "v1/accounts", "v1/property/summaries"]) assert.equal((await api(pending.cookie, "GET", route)).status, 404, route);
  step("a new sign-up is pending: one holding page, and every request to the proxy is 404");

  // 3. The owner sees the sign-up and approves it onto the client's tenant.
  const owner = makeSession({ email: OPERATOR, member: ownersOwnId, tenant: OWNER.slug, role: "owner" }, { env });
  const asked = (await api(owner, "GET", "v1/accounts")).json.accounts;
  assert.deepEqual(asked.map((a) => [a.email, a.name, a.status, a.verified]), [[NEWCOMER, CLIENT_NAME, "pending", true]]);
  assert.equal((await api(owner, "POST", `v1/accounts/${asked[0].id}/approve`, { tenant: "e2e-nowhere", member: made.members.client })).status, 422);
  assert.equal((await api(owner, "POST", `v1/accounts/${asked[0].id}/approve`, { tenant: CLIENT.slug, member: made.members.client })).status, 200);
  assert.match((await http(owner, "GET", "/house/accounts")).text, /Who has asked to sign in/);
  assert.match((await http(pending.cookie, "GET", "/house/pending")).text, /Your account is ready/);
  step("the owner approved the sign-up onto the client's tenant; the pending page now says to sign in again");

  // 4. The client signs in again and has their room. It is empty until the owner loads a list.
  const client = await signIn(NEWCOMER);
  assert.deepEqual([client.role, new URL(client.landed).pathname, client.identity.tenant, client.identity.member], ["client", "/house/property", CLIENT.slug, made.members.client]);
  assert.deepEqual((await api(client.cookie, "GET", "v1/property/houses")).json.houses, []);
  const ownerThere = makeSession({ email: OPERATOR, member: made.members.owner, tenant: CLIENT.slug, role: "owner" }, { env });

  // The leads are loaded by the runner's own script, 2,000 to a call: made-up ones, or the real file that was named.
  const leadsFile = process.env.E2E_LEADS_FILE ? path.resolve(process.env.E2E_LEADS_FILE) : path.join(mkdtempSync(path.join(tmpdir(), "wh-e2e-leads-")), "leads.json");
  if (!process.env.E2E_LEADS_FILE) writeFileSync(leadsFile, JSON.stringify(fixtureLeads(2600)));
  const fileLeads = JSON.parse(readFileSync(leadsFile, "utf8"));
  const importLeads = (args, token = CLIENT.token) => new Promise((resolve) => {
    const child = spawn(process.execPath, ["dist/import-leads.js", "--file", leadsFile, "--version", LEADS_VERSION, "--member", made.members.owner, ...args], { cwd: RUNNER, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "", WH_API_TOKEN: token } });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { out += c; });
    child.on("exit", (code) => resolve({ code, out }));
  });
  const cellsOf = (rows) => { const m = {}; for (const l of rows) { const k = `${l.market} sell ${l.sell_rating} profit ${l.profit_rating}`; m[k] = (m[k] ?? 0) + 1; } return m; };

  /** Keep everything up for a person to look at. The file is given the site's address and a fresh sign-in link for the made-up client. */
  const hold = async (file, what) => {
    clock += 61_000;
    const plan = await planSignIn({ email: NEWCOMER }, { env, now: clock, limiter, site: SITE, accounts });
    writeFileSync(file, JSON.stringify({ site: SITE, room: `${SITE}/house/property`, clientLink: plan?.link ?? null, pid: process.pid }));
    // A new build of the site is picked up by starting the site again; the runners and the databases stay as they are.
    let restarting = false;
    process.on("SIGUSR2", async () => {
      if (restarting) return;
      restarting = true;
      try {
        site.child.removeAllListeners("exit");
        const gone = new Promise((resolve) => site.child.once("exit", resolve));
        site.child.kill("SIGTERM");
        await gone;
        site = await startSite();
        console.log("ok  the site was started again");
      } catch (err) { console.error(`the site could not be started again: ${err instanceof Error ? err.message : err}`); }
      restarting = false;
    });
    step(`holding (${what}): the site is up at ${SITE}; the sign-in link for the made-up client is in the hold file. Stop this process to shut it down (the databases are then left for the next run to drop).`);
    await new Promise(() => {});
  };

  // The small word beside the wordmark: the owner's to set, through the site. The client cannot.
  assert.equal((await api(client.cookie, "POST", "v1/property/area", { area: "Anywhere" })).status, 404, "the area is the owner's to set");
  if (ROOM_AREA) {
    assert.deepEqual((await api(ownerThere, "POST", "v1/property/area", { area: ROOM_AREA })).json, { ok: true, area: ROOM_AREA });
    assert.equal((await api(client.cookie, "GET", "v1/property/houses")).json.area, ROOM_AREA);
  } else assert.equal((await api(client.cookie, "GET", "v1/property/houses")).json.area, null);

  // Show: the room with one real leads file in it and nothing else. Nothing made up is put beside it.
  if (SHOW) {
    const loaded = await importLeads(["--url", `http://127.0.0.1:${clientPort}`]);
    assert.equal(loaded.code, 0, loaded.out);
    assert.match(loaded.out, /The counts match the file\./);
    const shownCounts = (await api(client.cookie, "GET", "v1/property/leads/counts")).json.counts;
    assert.deepEqual(Object.fromEntries(shownCounts.cells.map((c) => [`${c.market} sell ${c.sell} profit ${c.profit}`, c.n])), cellsOf(fileLeads));
    assert.deepEqual([shownCounts.total, shownCounts.offList], [fileLeads.length, 0]);
    if (process.env.E2E_LEADS_SUMMARY) {
      const summaryOf = JSON.parse(readFileSync(path.resolve(process.env.E2E_LEADS_SUMMARY), "utf8"));
      assert.deepEqual([shownCounts.total, shownCounts.markets.on, shownCounts.markets.off], [summaryOf.leads, summaryOf.for_sale, summaryOf.not_for_sale], "the runner's counts are the list maker's own");
    }
    const inRoom = (await asAdmin(CLIENT.database, (c) => c.query(`select (select count(*)::int from properties) as houses, (select count(*)::int from properties where sheet is not null) as sheets,
      (select count(*)::int from property_decisions) as decisions, (select count(*)::int from property_messages) as emails, (select count(*)::int from property_letters) as letters,
      (select count(*)::int from property_viewings) as viewings, (select count(*)::int from approvals) as approvals,
      (select count(*)::int from property_replies) as replies, (select count(*)::int from property_notes) as notes`))).rows[0];
    assert.deepEqual(inRoom, { houses: fileLeads.length, sheets: 0, decisions: 0, emails: 0, letters: 0, viewings: 0, approvals: 0, replies: 0, notes: 0 }, "nothing but the leads file is in the room");
    assert.deepEqual([(await api(client.cookie, "GET", "v1/property/inbox")).json.total, (await api(client.cookie, "GET", "v1/property/pipeline")).json.stages.every((st) => st.count === 0)], [0, true]);
    step(`show: ${fileLeads.length} leads from the file named, and nothing else, are in the room (no fixture house, decision, email, letter, viewing, reply or note)`);
    await hold(SHOW, "show");
  }

  const fixture = readFileSync(path.join(RUNNER, "test/fixtures/property-list.json"), "utf8");
  assert.equal((await api(client.cookie, "POST", "v1/property/import?version=fixture-v1", fixture)).status, 404, "the import is not the client's");
  const imported = await api(ownerThere, "POST", "v1/property/import?version=fixture-v1", fixture);
  assert.deepEqual(imported.json, { imported: { total: 18, added: 18, changed: 0, unchanged: 0, onMarket: 8, offMarket: 10 } });
  step("the client signed in to their own room; the owner loaded the fixture list of 18 houses through the site (the client cannot)");

  // 5. The client uses the room, in dry run.
  const listing = (await api(client.cookie, "GET", "v1/property/houses")).json;
  assert.deepEqual([listing.houses.length, listing.mode, listing.mailbox.connected], [18, "dry_run", false]);
  const on = listing.houses.filter((h) => h.market === "on");
  const off = listing.houses.filter((h) => h.market === "off");
  assert.equal((await api(client.cookie, "POST", `v1/property/houses/${on[1].id}/decision`, { decision: "interested" })).status, 200);
  assert.equal((await api(client.cookie, "POST", `v1/property/houses/${on[3].id}/decision`, { decision: "pass" })).status, 422, "a pass needs a reason");
  assert.equal((await api(client.cookie, "POST", `v1/property/houses/${on[3].id}/decision`, { decision: "pass", reason: "Too far from my other houses." })).status, 200);
  assert.equal((await api(ownerThere, "POST", `v1/property/houses/${on[2].id}/decision`, { decision: "interested" })).status, 404, "the decision is the client's alone");
  const draft = (await api(client.cookie, "POST", `v1/property/houses/${on[0].id}/messages`, { kind: "enquire", to: { name: "E2E Agents", email: "sales@e2e-agents.example.test" } })).json.message;
  assert.equal(draft.status, "waiting_for_you");
  const yes = await api(client.cookie, "POST", `v1/property/messages/${draft.id}/decision`, { decision: "send", payloadHash: draft.payloadHash });
  assert.deepEqual([yes.json.status, yes.json.reason], ["approved_not_sent", "dry_run"]);
  const viewing = (await api(client.cookie, "POST", `v1/property/houses/${on[2].id}/messages`, { kind: "viewing", to: { email: "desk@e2e-agents.example.test" } })).json;
  assert.deepEqual([viewing.message.status, viewing.held], ["draft", "fails_checks"]);
  const offer = (await api(client.cookie, "POST", `v1/property/houses/${on[4].id}/messages`, { kind: "offer", to: { email: "desk@e2e-agents.example.test" }, offerAmount: 100000 })).json.message;
  assert.match(offer.body, /offer £100,000 for .*subject to contract/);
  const letter0 = (await api(client.cookie, "POST", `v1/property/houses/${off[0].id}/letters`, { ownerName: "A. E2E-Owner", ownerAddress: "9 E2E Row\nE2Eton\nZZ9 9ZZ" })).json.letter;
  const words = letter0.body.replace(/\[Say here, in your own words[^\]]*\]/, "I am looking for a house to buy on this road.").replace(/\[Say here how[^\]]*\]/, "You can write to me at the address above.");
  const letter = (await api(client.cookie, "POST", `v1/property/letters/${letter0.id}`, { body: words })).json.letter;
  assert.equal(letter.status, "waiting_for_you");
  const pdf = await api(client.cookie, "GET", `v1/property/letters/${letter.id}/pdf`);
  assert.equal(pdf.buffer.subarray(0, 5).toString("latin1"), "%PDF-");
  const posted = await api(client.cookie, "POST", `v1/property/letters/${letter.id}/decision`, { decision: "send", payloadHash: letter.payloadHash });
  assert.deepEqual([posted.json.status, posted.json.reason], ["approved_not_sent", "dry_run"]);
  const counts = (await asAdmin(CLIENT.database, (c) => c.query("select (select count(*)::int from actions) as actions, (select count(*)::int from approvals where status = 'approved' and consumed_at is not null) as yeses, (select count(*)::int from property_decisions) as decisions"))).rows[0];
  assert.deepEqual(counts, { actions: 0, yeses: 2, decisions: 2 });
  step("in dry run: two houses marked, an enquiry and a letter drafted and approved (2 yeses recorded, 0 actions carried out, nothing sent), a PDF made");

  // 5a. Viewings: a record, written down through the site by the client or by the owner for them. Nothing is sent and nothing waits for a yes.
  const inDays = (n) => new Date(Date.now() + n * 24 * 60 * 60 * 1000).toISOString();
  const booked = await api(client.cookie, "POST", `v1/property/houses/${on[0].id}/viewings`, { at: inDays(3), how: "agent" });
  assert.deepEqual([booked.status, booked.json.viewing.status, booked.json.viewing.how], [200, "booked", "agent"]);
  assert.equal((await api(ownerThere, "POST", `v1/property/houses/${off[0].id}/viewings`, { at: inDays(9), how: "owner" })).status, 200);
  const been = (await api(client.cookie, "POST", `v1/property/houses/${on[1].id}/viewings`, { at: inDays(-2), how: "open" })).json.viewing;
  assert.equal((await api(client.cookie, "POST", `v1/property/viewings/${been.id}`, { status: "done" })).json.viewing.status, "done");
  assert.deepEqual([(await api(client.cookie, "POST", `v1/property/viewings/${been.id}`, { status: "cancelled" })).status, (await api(client.cookie, "POST", `v1/property/houses/${on[3].id}/viewings`, { at: inDays(3), how: "agent" })).json.reason], [409, "house_passed"]);
  assert.equal((await api(client.cookie, "POST", `v1/property/houses/${on[0].id}/viewings`, { at: inDays(3), how: "agent", note: "bring the keys" })).status, 422, "there is nowhere to put a note or a name");
  assert.deepEqual((await api(client.cookie, "GET", "v1/property/houses")).json.houses.flatMap((h) => h.viewings.map((v) => v.status)).sort(), ["booked", "booked", "done"]);
  assert.deepEqual((await asAdmin(CLIENT.database, (c) => c.query("select (select count(*)::int from actions) as actions, (select count(*)::int from approvals) as approvals"))).rows[0], { actions: 0, approvals: 2 });
  step("viewings: two booked and one done, recorded through the site by the client and the owner; a passed house and a note are refused; no approval and no action came of it");

  // 5b. The client's own wording: read, changed by the client alone, and shown on its page. The list's reasons are on the sheet.
  const templates = (await api(client.cookie, "GET", "v1/property/templates")).json.templates;
  assert.deepEqual(templates.map((t) => t.kind), ["enquire", "viewing", "offer", "letter", "contact"]);
  assert.equal((await api(client.cookie, "POST", "v1/property/templates/contact", { body: "Telephone 07000 000000" })).status, 200);
  assert.equal((await api(client.cookie, "POST", "v1/property/templates/offer", { subject: "Offer", body: "I offer {{offer_figure}} for {{address}}." })).status, 422, "an offer template without 'subject to contract' is refused");
  assert.equal((await api(ownerThere, "POST", "v1/property/templates/enquire", { subject: "x", body: "y" })).status, 404, "the wording is the client's to change, not the owner's");
  assert.equal((await api(client.cookie, "POST", "v1/property/templates/letter/preview", {})).json.preview.body.endsWith(`Yours sincerely,\n\n${CLIENT_NAME}\nTelephone 07000 000000`), true);
  assert.match((await http(client.cookie, "GET", "/house/property/templates")).text, /Your wording/);
  assert.equal((await api(client.cookie, "GET", `v1/property/houses/${on[0].id}`)).json.house.sheet.why.length, 3);
  step("the client read and changed their own wording through the site (a broken offer template is refused; the owner cannot change it)");

  // 5c. The client's own settings, the weekly summary, and stopping everything.
  const settings = (await api(client.cookie, "GET", "v1/property/settings")).json;
  assert.deepEqual([settings.mode, settings.stopped, settings.settings.auto.enquire.on, settings.settings.auto.viewing.on, settings.settings.auto.letter.on, Object.hasOwn(settings.settings.auto, "offer")], ["dry_run", false, false, false, false, false]);
  // In dry run nothing can be put on "without asking": there is no mailbox. An offer has no switch at all.
  await api(client.cookie, "POST", "v1/property/templates/enquire/confirm", {});
  assert.equal((await api(client.cookie, "POST", "v1/property/settings", { limits: { agentEmailsPerDay: 3 }, rules: { minProfitRating: 3 }, notify: { weekly: false } })).status, 200);
  const refused = await api(client.cookie, "POST", "v1/property/settings", { auto: { enquire: true } });
  assert.deepEqual([refused.status, refused.json.reason], [409, "cannot_turn_on:enquire:mailbox"]);
  assert.equal((await api(client.cookie, "POST", "v1/property/settings", { auto: { offer: true } })).status, 422);
  assert.equal((await api(ownerThere, "POST", "v1/property/settings", { waitMinutes: 10 })).status, 404, "the settings are the client's to change");
  assert.equal((await api(ownerThere, "GET", "v1/property/settings")).json.settings.limits.agentEmailsPerDay, 3);
  assert.match((await http(client.cookie, "GET", "/house/property/settings")).text, /Settings/);
  // The weekly summary, written now because the owner asked, read by the client.
  assert.equal((await api(ownerThere, "POST", `v1/rooms/${CLIENT.slug}-property:property/run`, {})).status, 202);
  let summaries = [];
  for (let i = 0; i < 40 && summaries.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    summaries = (await api(client.cookie, "GET", "v1/property/summaries")).json.summaries;
  }
  assert.equal(summaries.length, 1);
  const summary = (await api(client.cookie, "GET", `v1/outputs/${summaries[0].id}`)).json.body;
  assert.match(summary, /Dry run\./);
  assert.match(summary, /## Viewings\n\n- Booked this week: 3\n- Booked in the last 30 days: 3\n- Booked in total: 3\n- Done so far: 1\n- Coming up: 2\n/);
  assert.match((await http(client.cookie, "GET", "/house/property/summary")).text, /The White House/);
  // The client can stop everything and cannot start it again; the owner can.
  assert.equal((await api(client.cookie, "POST", "v1/kill-switch", { on: true })).status, 200);
  assert.equal((await api(client.cookie, "GET", "v1/property/settings")).json.stopped, true);
  assert.equal((await api(client.cookie, "POST", "v1/kill-switch", { on: false })).status, 403);
  assert.equal((await api(ownerThere, "POST", "v1/kill-switch", { on: false })).status, 200);
  assert.equal((await api(client.cookie, "GET", "v1/property/settings")).json.stopped, false);
  // Nobody was sent a notice: this run has no sender, and that is what was written down.
  const notices = (await asAdmin(CLIENT.database, (c) => c.query("select kind, outcome from property_notices order by created_at"))).rows;
  assert.ok(notices.length >= 1 && notices.every((n) => n.outcome === "no_sender" || n.outcome === "switched_off"), JSON.stringify(notices));
  step("the client's settings (nothing can go without asking in dry run; no switch for an offer), the weekly summary, and stopping everything (only the owner starts it again)");

  // 5d. Leads: loaded by the runner's own script in pieces, read through the site, and worked like houses.
  // It will not send anything anywhere but this machine unless it is told to, and then only over https.
  const elsewhere = await importLeads(["--url", "https://runner.example.test"]);
  assert.deepEqual([elsewhere.code, /that address is not this machine\. Nothing was sent\./.test(elsewhere.out)], [1, true], elsewhere.out);
  assert.equal((await importLeads(["--url", "http://runner.example.test", "--allow-remote"])).code, 1, "never over plain http to somewhere else");
  const wrongToken = await importLeads(["--url", `http://127.0.0.1:${clientPort}`], OWNER.token);
  assert.deepEqual([wrongToken.code, /the runner answered 401/.test(wrongToken.out)], [1, true], wrongToken.out);
  assert.equal((await api(client.cookie, "GET", "v1/property/leads/counts")).json.counts.total, 0, "none of those stored a lead");
  const loaded = await importLeads(["--url", `http://127.0.0.1:${clientPort}`]);
  assert.equal(loaded.code, 0, loaded.out);
  assert.match(loaded.out, /The counts match the file\./);
  assert.equal((loaded.out.match(/^leads \d+ to \d+:/gm) ?? []).length, Math.ceil(fileLeads.length / 2000), "2,000 to a call");
  for (const secret of [CLIENT.token, OWNER.token]) assert.ok(!loaded.out.includes(secret) && !wrongToken.out.includes(secret), "a token was printed");
  // The counts, through the site, against the file itself (and the list maker's own summary of it, when given).
  const leadCounts = (await api(client.cookie, "GET", "v1/property/leads/counts")).json.counts;
  const held = Object.fromEntries(leadCounts.cells.map((c) => [`${c.market} sell ${c.sell} profit ${c.profit}`, c.n]));
  assert.deepEqual(held, cellsOf(fileLeads));
  assert.deepEqual([leadCounts.total, leadCounts.markets.on, leadCounts.markets.off, leadCounts.offList, leadCounts.version], [fileLeads.length, fileLeads.filter((l) => l.market === "on").length, fileLeads.filter((l) => l.market === "off").length, 0, { label: LEADS_VERSION, complete: true, at: leadCounts.version.at }]);
  const nextOf = {}; for (const l of fileLeads) nextOf[l.next] = (nextOf[l.next] ?? 0) + 1;
  assert.deepEqual(Object.fromEntries(leadCounts.next.map((x) => [x.next, x.n])), nextOf);
  if (process.env.E2E_LEADS_SUMMARY) {
    const summaryOf = JSON.parse(readFileSync(path.resolve(process.env.E2E_LEADS_SUMMARY), "utf8"));
    assert.deepEqual([leadCounts.total, leadCounts.markets.on, leadCounts.markets.off, held], [summaryOf.leads, summaryOf.for_sale, summaryOf.not_for_sale, summaryOf.by_rating], "the runner's counts are the list maker's own");
  }
  step(`leads: ${fileLeads.length} loaded by the runner's script in ${Math.ceil(fileLeads.length / 2000)} calls and marked complete; every count the site gives (${leadCounts.cells.length} pairs of ratings, ${leadCounts.next.length} next steps) is the file's${process.env.E2E_LEADS_SUMMARY ? " and the list maker's summary's" : ""}; the script refuses any address but this machine`);

  // The leads are read a page at a time through the site, with filters; loading them is not the site's to do at all.
  const page1 = (await api(client.cookie, "GET", "v1/property/leads")).json;
  assert.deepEqual([page1.total, page1.leads.length, page1.per, page1.leads[0].rank, page1.pages], [fileLeads.length, 50, 50, 1, Math.ceil(fileLeads.length / 50)]);
  const offLeads = (await api(client.cookie, "GET", "v1/property/leads?market=off&sell=3&per=200")).json;
  assert.deepEqual([offLeads.total, offLeads.leads.every((l) => l.market === "off" && l.sellRating >= 3)], [fileLeads.filter((l) => l.market === "off" && l.sell_rating >= 3).length, true]);
  const onLeads = (await api(client.cookie, "GET", "v1/property/leads?market=on")).json.leads;
  assert.equal((await api(ownerThere, "GET", "v1/property/leads?profit_is=4&market=off")).json.total, fileLeads.filter((l) => l.market === "off" && l.profit_rating === 4).length);
  for (const who of [client.cookie, ownerThere]) assert.equal((await api(who, "POST", "v1/property/leads/import", { version: "x", leads: [] })).status, 404);
  assert.equal((await api(client.cookie, "GET", "v1/property/leads?owner=someone")).status, 404, "a filter that is not one is not passed on");
  assert.equal((await api(client.cookie, "GET", "v1/property/houses")).json.houses.length, 18, "the short list is still the 18 houses with a sheet");
  // A lead takes what a house takes.
  const [leadA, leadB, leadC] = offLeads.leads;
  const openedLead = (await api(client.cookie, "GET", `v1/property/houses/${leadA.id}`)).json.house;
  assert.deepEqual([openedLead.sheet, openedLead.lead.sell_rating, typeof openedLead.lead.sell_basis, openedLead.onList], [null, leadA.sellRating, "string", true]);
  assert.equal((await api(client.cookie, "POST", `v1/property/houses/${leadA.id}/decision`, { decision: "interested" })).status, 200);
  assert.equal((await api(client.cookie, "POST", `v1/property/houses/${leadB.id}/decision`, { decision: "pass", reason: "Too close to the main road." })).status, 200);
  assert.equal((await api(client.cookie, "POST", `v1/property/houses/${leadA.id}/viewings`, { at: inDays(5), how: "owner" })).status, 200);
  assert.equal((await api(client.cookie, "GET", "v1/property/houses")).json.comingUp.viewings.some((v) => v.propertyId === leadA.id), true);
  const enquiry = (await api(client.cookie, "POST", `v1/property/houses/${onLeads[0].id}/messages`, { kind: "enquire", to: { email: "sales@e2e-agents.example.test" } })).json;
  assert.equal(enquiry.message.status, "waiting_for_you");
  assert.equal((await api(client.cookie, "POST", `v1/property/houses/${onLeads[0].id}/messages`, { kind: "offer", offerAmount: 90000 })).json.reason, "offer_needs_a_sheet");
  // A letter to "The Owner" at the lead's own address, once the client's letter has no part left to fill in.
  assert.equal((await api(client.cookie, "POST", "v1/property/letter-batches", { n: 3, filter: {} })).json.reason, "letter_not_ready");
  assert.equal((await api(client.cookie, "POST", "v1/property/templates/letter", { body: "Dear {{owner_name}},\n\nI am writing to ask whether you would consider selling {{address}}.\n\nI buy houses in this area to do up, and I can move quickly. If you would ever think of selling, I would be glad to hear from you." })).status, 200);
  const toOwner = (await api(client.cookie, "POST", `v1/property/houses/${leadA.id}/letters`, { toTheOwner: true })).json;
  assert.deepEqual([toOwner.letter.status, toOwner.letter.ownerName, toOwner.letter.ownerAddress, toOwner.letter.toTheOwner], ["waiting_for_you", "The Owner", `${leadA.address}\n${leadA.postcode}`, true]);
  assert.match(toOwner.letter.body, /^Dear Owner,/);
  assert.equal((await api(client.cookie, "POST", `v1/property/houses/${leadB.id}/letters`, { toTheOwner: true })).json.reason, "house_passed");
  assert.equal((await api(client.cookie, "POST", `v1/property/houses/${onLeads[0].id}/letters`, { toTheOwner: true })).json.reason, "on_the_market");
  step("leads through the site: a page of 50 in rank order, filters, a lead opened; interested, pass, a viewing, an enquiry to an agent and a letter to The Owner, each by the same routes as a house");

  // Letters prepared together: the count, the first three in full and the wording are shown; one yes, the client's, covers them.
  const before = (await asAdmin(CLIENT.database, (c) => c.query("select (select count(*)::int from approvals) as approvals, (select count(*)::int from actions) as actions"))).rows[0];
  const batch = (await api(ownerThere, "POST", "v1/property/letter-batches", { n: 12, filter: { sell: "3" } })).json.batch;
  assert.deepEqual([batch.count, batch.prepared, batch.first.length, batch.first.every((l) => l.recipient[0] === "The Owner" && /^Dear Owner,/.test(l.body)), batch.mode], [12, 12, 3, true, "dry_run"]);
  assert.ok(!batch.first.some((l) => l.propertyId === leadA.id || l.propertyId === leadB.id), "not a lead already written to, nor one passed on");
  assert.equal(batch.first[0].propertyId, leadC.id, "the best-ranked that are left, in order");
  assert.equal((await api(ownerThere, "POST", `v1/property/letter-batches/${batch.id}/decision`, { decision: "send", shownHash: batch.shownHash })).status, 404, "the yes is the client's alone");
  assert.equal((await api(client.cookie, "POST", `v1/property/letter-batches/${batch.id}/decision`, { decision: "send", shownHash: "0".repeat(64) })).json.reason, "not_what_was_shown");
  const shown = (await api(client.cookie, "GET", `v1/property/letter-batches/${batch.id}`)).json.batch;
  const yesToAll = (await api(client.cookie, "POST", `v1/property/letter-batches/${batch.id}/decision`, { decision: "send", shownHash: shown.shownHash })).json;
  assert.deepEqual([yesToAll.result.yes, yesToAll.result.approvedNotSent, yesToAll.result.posted, yesToAll.result.refused, yesToAll.batch.count, yesToAll.batch.standing.approvedNotSent], [12, 12, 0, 0, 0, 12]);
  const afterBatch = (await asAdmin(CLIENT.database, (c) => c.query("select (select count(*)::int from approvals) as approvals, (select count(*)::int from approvals where status = 'approved' and consumed_at is not null) as yeses, (select count(*)::int from actions) as actions, (select count(*)::int from property_letters where status in ('sent', 'sending')) as posted"))).rows[0];
  assert.deepEqual([afterBatch.approvals - before.approvals, afterBatch.actions, afterBatch.posted], [12, 0, 0], "an approval for each letter, each with its own yes; in dry run nothing was carried out or posted");
  // A second batch, left waiting for its yes, so that the screen can be looked at.
  const waitingBatch = (await api(client.cookie, "POST", "v1/property/letter-batches", { n: 5, filter: { sell: "3" } })).json.batch;
  assert.deepEqual([waitingBatch.count, waitingBatch.first.some((l) => batch.first.some((b) => b.propertyId === l.propertyId))], [5, false]);
  step("letters prepared together through the site: 12 to The Owner, the first three shown in full with the wording; a yes for anything but what was shown is refused; the client's one yes recorded on all 12 (dry run: nothing posted)");

  // Where each house stands, read through the site by the client and by the owner; nobody else, and nothing can be sent to it.
  const pipeline = (await api(client.cookie, "GET", "v1/property/pipeline")).json;
  const stageOf = Object.fromEntries(pipeline.stages.map((st) => [st.stage, st]));
  assert.deepEqual(pipeline.stages.map((st) => st.stage), ["waiting", "interested", "draft", "letter_approved", "email_approved", "replied", "viewing_booked", "viewed", "passed"]);
  assert.deepEqual([stageOf.passed.count, stageOf.passed.houses.map((h) => h.id).sort()], [2, [on[3].id, leadB.id].sort()]);
  // Twelve letters approved together; the one approved by itself is for a house that also has a viewing booked, which is where that house stands.
  assert.deepEqual([stageOf.viewed.houses.map((h) => h.id), stageOf.letter_approved.count, stageOf.viewing_booked.houses.some((h) => h.id === off[0].id), stageOf.waiting.count >= 6], [[on[1].id], 12, true, true]);
  assert.ok(stageOf.waiting.houses.filter((h) => h.items.some((i) => i.batchId === waitingBatch.id)).length === 5, "the letters prepared together say which batch they are of");
  assert.deepEqual((await api(ownerThere, "GET", "v1/property/pipeline")).json, pipeline);
  assert.deepEqual([(await api(pending.cookie, "GET", "v1/property/pipeline")).status, (await api(client.cookie, "POST", "v1/property/pipeline", {})).status], [404, 404]);
  step("the pipeline through the site: nine places, each house in one; the same for the client and the owner; nothing can be sent to it");

  // The summary, written again now that there are leads.
  assert.equal((await api(ownerThere, "POST", `v1/rooms/${CLIENT.slug}-property:property/run`, {})).status, 202);
  for (let i = 0; i < 40 && summaries.length < 2; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    summaries = (await api(client.cookie, "GET", "v1/property/summaries")).json.summaries;
  }
  assert.equal(summaries.length, 2);
  const withLeads = (await api(client.cookie, "GET", `v1/outputs/${summaries[0].id}`)).json.body;
  assert.match(withLeads, new RegExp(`## Leads\\n\\n- On your list: ${fileLeads.length.toLocaleString("en-GB")} \\(`));
  assert.match(withLeads, /## Letters to owners\n\n- Prepared: 19\n- Approved: 13\n- Posted: 0\n/);
  step("the weekly summary now counts the leads by rating, and the letters prepared, approved and posted");

  // 5e. The Inbox: replies written down through the site, what needs a reply, a note on a house, and the list's orders.
  const reply = (who, id, body) => api(who, "POST", `v1/property/houses/${id}/replies`, body);
  const justNow = () => new Date().toISOString();
  assert.deepEqual((await api(client.cookie, "GET", "v1/property/inbox")).json.needsReply, 0);
  // The owner rang about the house the client wrote to: it needs a reply.
  const rang = await reply(client.cookie, leadA.id, { at: justNow(), how: "phone", from: "owner", said: "Rang to say they might sell in the spring, and asked what we would pay." });
  assert.deepEqual([rang.status, rang.json.reply.how, rang.json.reply.source, rang.json.reply.mayChange], [200, "phone", "recorded", true]);
  assert.equal((await reply(client.cookie, leadA.id, { at: justNow(), how: "phone", from: "owner", said: "x", name: "E2E Name" })).status, 422, "there is nowhere to put a name");
  assert.equal((await reply(pending.cookie, leadA.id, { at: justNow(), how: "phone", from: "owner", said: "x" })).status, 404);
  // The agent wrote back about a house that is for sale (typed in by the owner of the house, for the client): dealt with.
  const wrote = (await reply(ownerThere, onLeads[0].id, { at: justNow(), how: "email", from: "agent", said: "Still available. Viewings are on Saturdays." })).json.reply;
  assert.equal((await api(client.cookie, "POST", `v1/property/replies/${wrote.id}`, { said: "Still available. Viewings are on Saturday mornings." })).json.reply.said, "Still available. Viewings are on Saturday mornings.");
  assert.deepEqual((await api(client.cookie, "POST", `v1/property/houses/${onLeads[0].id}/dealt-with`, {})).json, { ok: true, replies: 1 });
  // A reply by post to one of the letters approved together: dealt with, so the house stands at "replied".
  const answered = batch.first[1].propertyId;
  assert.equal((await reply(client.cookie, answered, { at: justNow(), how: "post", from: "owner", said: "Wrote back to say not this year." })).status, 200);
  assert.equal((await api(client.cookie, "POST", `v1/property/houses/${answered}/dealt-with`, {})).status, 200);
  // A reply that led to a viewing: recording the viewing answers it.
  assert.equal((await reply(client.cookie, leadC.id, { at: justNow(), how: "phone", from: "owner", said: "Come and have a look next week." })).status, 200);
  assert.equal((await api(client.cookie, "POST", `v1/property/houses/${leadC.id}/viewings`, { at: inDays(6), how: "owner" })).status, 200);
  // One typed by mistake, taken away again.
  const slip = (await reply(client.cookie, leadC.id, { at: justNow(), how: "text", from: "owner", said: "Typed against the wrong house." })).json.reply;
  assert.equal((await api(client.cookie, "POST", `v1/property/replies/${slip.id}/remove`, {})).status, 200);
  const box = (await api(client.cookie, "GET", "v1/property/inbox")).json;
  assert.deepEqual([box.needsReply, box.conversations[0].id, box.conversations[0].needsReply, box.conversations.filter((c) => c.replies > 0).length], [1, leadA.id, true, 4]);
  assert.deepEqual((await api(ownerThere, "GET", "v1/property/inbox")).json, box);
  const talked = (await api(client.cookie, "GET", `v1/property/houses/${leadA.id}`)).json;
  assert.deepEqual([talked.needsReply, talked.replies.length, (await api(client.cookie, "GET", `v1/property/houses/${leadC.id}`)).json.replies.length], [true, 1, 1]);
  const after = Object.fromEntries((await api(client.cookie, "GET", "v1/property/pipeline")).json.stages.map((st) => [st.stage, st.houses]));
  assert.deepEqual([after.replied.map((h) => [h.id, h.needsReply]), after.viewing_booked.some((h) => h.id === leadC.id), after.waiting.find((h) => h.id === leadA.id).needsReply], [[[answered, false]], true, true]);
  // The client's note on a house.
  assert.deepEqual((await api(client.cookie, "POST", `v1/property/houses/${leadA.id}/note`, { note: "Corner plot. Ask about the side access." })).json.note.text, "Corner plot. Ask about the side access.");
  assert.equal((await api(client.cookie, "GET", `v1/property/houses/${leadA.id}`)).json.note.text, "Corner plot. Ask about the side access.");
  assert.equal((await api(client.cookie, "POST", `v1/property/houses/${leadA.id}/note`, { note: "x".repeat(4001) })).status, 422);
  // The list's money line and its orders; a count of letters that falls as they are written.
  const byRoom = (await api(client.cookie, "GET", "v1/property/leads?sort=room&market=on")).json;
  assert.deepEqual([byRoom.leads.length, Object.hasOwn(byRoom.leads[0], "mostToPay"), Object.hasOwn(byRoom.leads[0], "mostToPayLow"), (await api(client.cookie, "GET", "v1/property/leads?sort=value")).status, (await api(client.cookie, "GET", "v1/property/leads?sort=price")).status], [50, true, true, 200, 404]);
  const letterLeads = fileLeads.filter((l) => l.market === "off" && l.next === "Send a letter" && l.num !== "").length;
  const readyNow = (await api(client.cookie, "GET", "v1/property/leads?ready=letter&next=Send%20a%20letter&per=1")).json.total;
  const written = (await asAdmin(CLIENT.database, (c) => c.query("select count(distinct l.property_id)::int as n from property_letters l join properties p on p.property_id = l.property_id where p.lead is not null and p.next_step = 'Send a letter'"))).rows[0].n;
  assert.ok(written > 0 && readyNow < letterLeads && readyNow >= letterLeads - written - 1, `${readyNow} ready of ${letterLeads}, ${written} written to`);
  // None of it reached the summary's words or an event.
  const leaked = (await asAdmin(CLIENT.database, (c) => c.query("select (select count(*)::int from events where payload::text ~ 'sell in the spring|Saturday mornings|not this year|look next week|side access' or summary ~ 'sell in the spring|Saturday mornings|not this year|look next week|side access') as events, (select count(*)::int from outputs where body ~ 'sell in the spring|Saturday mornings|not this year|look next week|side access') as outputs"))).rows[0];
  assert.deepEqual(leaked, { events: 0, outputs: 0 });
  step("the inbox through the site: replies written down by the client and by the owner for them, corrected, dealt with and taken away; one conversation needs a reply; a note saved; the list sorted; the count of letters falls as they are written; no word of a reply or a note is in an event or a summary");

  // 6. Isolation: the client's session reaches nothing of the owner's, by the site.
  const ownerEventsBefore = (await asAdmin(OWNER.database, (c) => c.query("select coalesce(max(seq), 0)::int as n from events"))).rows[0].n;
  for (const route of ["v1/house", "v1/accounts", "v1/instructions", "v1/rooms/roots:data/approvals", "v1/rooms/salekh-ventures:outreach/followups", "v1/property/decisions"]) {
    const r = await api(client.cookie, "GET", route);
    assert.deepEqual([r.status, /roots|mastore|twilight|salekh-ventures/i.test(r.text)], [404, false], route);
  }
  for (const route of ["v1/ask", `v1/accounts/${asked[0].id}/revoke`, "v1/property/letter-wording", "v1/property/import"]) assert.equal((await api(client.cookie, "POST", route, {})).status, 404, route);
  const forged = client.cookie.replace(/\.[^.]+$/, `.${"A".repeat(43)}`);
  assert.equal((await api(forged, "GET", "v1/property/houses")).status, 401);
  assert.equal((await asAdmin(OWNER.database, (c) => c.query("select count(*)::int as n from properties"))).rows[0].n, 0, "nothing of the client's is in the owner's database");
  assert.equal((await asAdmin(OWNER.database, (c) => c.query("select coalesce(max(seq), 0)::int as n from events"))).rows[0].n, ownerEventsBefore, "and nothing the client did touched the owner's log");
  step("isolation: with the client's session, every one of the owner's paths is 404, a forged session is 401, and the owner's database is untouched");

  // 7. Screenshots of the real running pages, through a local proxy that carries the session (headless Chrome cannot be handed a cookie).
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    let cookie = null;
    const proxy = createServer(async (req, res) => {
      try {
        // A page 390 wide is shown in a frame of that width (Chrome will not open a window so narrow). The frame's page comes from here, so that Chrome waits for what loads inside it.
        if (req.url.startsWith("/__frame?")) {
          const q = new URL(req.url, "http://frame").searchParams;
          res.writeHead(200, { "content-type": "text/html" });
          return res.end(`<!doctype html><html><body style="margin:0;background:#fff"><iframe src="${q.get("u")}" width="390" height="${Number(q.get("h"))}" style="border:0;display:block;margin:0 auto"></iframe></body></html>`);
        }
        const upstream = await fetch(`${SITE}${req.url}`, { headers: { ...(cookie ? { cookie: `wh_session=${cookie}` } : {}), accept: req.headers.accept ?? "*/*" }, redirect: "manual" });
        const headers = {};
        for (const name of ["content-type", "location"]) if (upstream.headers.get(name)) headers[name] = upstream.headers.get(name).replace(SITE, `http://127.0.0.1:${shotPort}`);
        res.writeHead(upstream.status, headers);
        res.end(Buffer.from(await upstream.arrayBuffer()));
      } catch { res.writeHead(502); res.end(); }
    });
    await new Promise((resolve) => proxy.listen(shotPort, "127.0.0.1", resolve));
    const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    // Chrome is waited for without blocking this process: the proxy above has to answer it.
    const run = (command, args) => new Promise((resolve) => { const c = spawn(command, args, { stdio: "ignore" }); const t = setTimeout(() => c.kill("SIGKILL"), 60_000); c.on("exit", () => { clearTimeout(t); resolve(); }); });
    const shoot = async (name, route, who, heights) => {
      cookie = who;
      for (const [width, height] of [[390, heights[0]], [1440, heights[1]]]) {
        const out = path.join(SHOTS, `${name}-${width}.png`);
        const url = `http://127.0.0.1:${shotPort}${route}`;
        if (width === 390) {
          await run(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1", "--virtual-time-budget=15000", `--window-size=600,${height}`, `--screenshot=${out}`, `http://127.0.0.1:${shotPort}/__frame?h=${height}&u=${encodeURIComponent(route)}`]);
          await run("sips", ["--cropToHeightWidth", String(height), "390", out]);
        } else {
          await run(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1", "--virtual-time-budget=15000", `--window-size=${width},${height}`, `--screenshot=${out}`, url]);
        }
      }
    };
    await shoot("running-01-sign-in", "/house/sign-in", null, [760, 800]);
    await shoot("running-02-pending", "/house/pending", pending.cookie, [620, 700]);
    await shoot("running-03-leads", "/house/property", client.cookie, [5200, 2400]);
    await shoot("running-04-lead-not-for-sale", `/house/property?house=${leadA.id}`, client.cookie, [5600, 2600]);
    await shoot("running-05-lead-for-sale", `/house/property?house=${onLeads[0].id}`, client.cookie, [5600, 2600]);
    await shoot("running-06-letters-prepared-together", `/house/property?batch=${waitingBatch.id}`, client.cookie, [7600, 3600]);
    await shoot("running-07-short-list", "/house/property?list=short", client.cookie, [5200, 2600]);
    await shoot("running-08-short-list-house-for-sale", `/house/property?house=${on[0].id}`, client.cookie, [7200, 3600]);
    await shoot("running-09-short-list-house-not-for-sale", `/house/property?house=${off[0].id}`, client.cookie, [6400, 3200]);
    await shoot("running-10-offer-draft", `/house/property?house=${on[4].id}`, client.cookie, [6400, 3200]);
    await shoot("running-11-passed", `/house/property?house=${on[3].id}`, client.cookie, [5200, 2400]);
    await shoot("running-12-today", "/house/property?tab=today", client.cookie, [4200, 2600]);
    await shoot("running-13-pipeline", "/house/property?tab=pipeline", client.cookie, [3600, 2400]);
    await shoot("running-18-inbox", "/house/property?tab=inbox", client.cookie, [1700, 1100]);
    await shoot("running-19-inbox-letter-and-reply", `/house/property?tab=inbox&house=${answered}`, client.cookie, [1700, 1100]);
    await shoot("running-20-inbox-agent", `/house/property?tab=inbox&house=${onLeads[0].id}`, client.cookie, [1700, 1100]);
    await shoot("running-14-settings", "/house/property/settings", client.cookie, [4600, 3000]);
    await shoot("running-15-your-wording", "/house/property/templates", client.cookie, [2400, 1800]);
    await shoot("running-16-owner-sign-ups", "/house/accounts", owner, [900, 800]);
    await shoot("running-17-owner-in-client-room", "/house/property", ownerThere, [5400, 2600]);
    proxy.close();
    step(`screenshots of the running pages written to ${path.relative(ROOT, SHOTS)}`);
  }

  // Hold: keep the two runners, the site and both throwaway databases up so a person can look at the room in a browser.
  if (process.env.E2E_HOLD) await hold(path.resolve(process.env.E2E_HOLD), "after the whole run");

  // 7b. The pre-flight script, against these runners and this site: every line passes; with the two tokens the wrong
  // way round it fails and says so; and neither run prints a token, the secret or a session.
  const preflight = (over = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, "preflight.mjs")], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: {
      PATH: process.env.PATH ?? "", PREFLIGHT_SITE_URL: SITE, PREFLIGHT_OWNER_RUNNER_URL: `http://127.0.0.1:${ownerPort}`, PREFLIGHT_CLIENT_RUNNER_URL: `http://127.0.0.1:${clientPort}`,
      PREFLIGHT_OWNER_TOKEN: OWNER.token, PREFLIGHT_CLIENT_TOKEN: CLIENT.token, PREFLIGHT_SESSION_SECRET: SECRET,
      PREFLIGHT_CLIENT_EMAIL: NEWCOMER, PREFLIGHT_CLIENT_TENANT: CLIENT.slug, PREFLIGHT_CLIENT_MEMBER: made.members.client, ...over,
    } });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { out += c; });
    child.on("exit", (code) => resolve({ code, out }));
  });
  const approvalsBeforePreflight = (await asAdmin(CLIENT.database, (c) => c.query("select count(*)::int as n from approvals"))).rows[0].n;
  const good = await preflight();
  assert.equal(good.code, 0, good.out);
  assert.match(good.out, /\n\d+ passed, 0 failed\. Ready to invite the client\./);
  assert.ok(!/^FAIL/m.test(good.out) && (good.out.match(/^PASS/gm) ?? []).length >= 14, good.out);
  const crossed = await preflight({ PREFLIGHT_OWNER_TOKEN: CLIENT.token, PREFLIGHT_CLIENT_TOKEN: OWNER.token });
  assert.equal(crossed.code, 1);
  assert.match(crossed.out, /^FAIL {2}the client's runner refuses the owner's token/m);
  assert.match(crossed.out, /Do not invite the client until every line passes\./);
  for (const run of [good, crossed]) for (const secret of [OWNER.token, CLIENT.token, SECRET, client.cookie]) assert.ok(!run.out.includes(secret), "a secret was printed");
  const leftover = (await api(owner, "GET", "v1/accounts")).json.accounts.filter((a) => a.email.endsWith("@preflight.invalid"));
  assert.ok(leftover.length >= 1 && leftover.every((a) => a.status === "revoked"), "the throwaway sign-up was revoked again");
  assert.equal((await asAdmin(CLIENT.database, (c) => c.query("select count(*)::int as n from approvals"))).rows[0].n, approvalsBeforePreflight, "the pre-flight changed nothing in the client's database");
  step(`the pre-flight script: ${(good.out.match(/^PASS/gm) ?? []).length} lines pass against these runners and this site; with the tokens crossed it fails and says so; no secret is printed`);

  // 8. Revoking works at once (done last, so the pictures above show the room in use).
  assert.equal((await api(owner, "POST", `v1/accounts/${asked[0].id}/revoke`, {})).status, 200);
  assert.equal((await api(client.cookie, "GET", "v1/property/houses")).status, 401);
  assert.equal(await signIn(NEWCOMER), null);
  step("the owner revoked the account: the client's very next request is 401, and no new link is made");
}

let failed = null;
try {
  await main();
} catch (err) {
  failed = err;
}
for (const child of children) { child.removeAllListeners("exit"); child.kill("SIGTERM"); }
await new Promise((resolve) => setTimeout(resolve, 500));
await drop(OWNER).catch(() => undefined);
await drop(CLIENT).catch(() => undefined);
if (failed) { console.error(`FAILED after ${steps.length} steps: ${failed.stack ?? failed}`); process.exit(1); }
console.log(`\nend to end: ${steps.length} steps passed. Both throwaway databases dropped.`);
process.exit(0);
