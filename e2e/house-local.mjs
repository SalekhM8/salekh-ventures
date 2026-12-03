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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const RUNNER = path.join(ROOT, "white-house/runner");
const SHOTS = process.argv[2] ? path.resolve(process.argv[2]) : null;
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
const CLIENT = { database: "wh_e2e_client", prefix: "wh_e2eclient", slug: "e2e-client", tenantId: randomUUID(), token: `e2e-client-token-${"b".repeat(24)}`, passwords: { agent: "e2e-client-agent-pw-04", gateway: "e2e-client-gateway-pw-05", ui: "e2e-client-ui-pw-006" } };
const OPERATOR = "operator@e2e-operator.example.test";
const NEWCOMER = "newcomer@e2e-client.example.test";
const SECRET = `e2e-session-secret-${"c".repeat(24)}`;
const children = [];
const steps = [];
const step = (line) => { steps.push(line); console.log(`ok  ${line}`); };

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
  const made = await bootstrap({ adminUrl: adminUrl(CLIENT.database), passwords: CLIENT.passwords, rolePrefix: CLIENT.prefix, tenantId: CLIENT.tenantId, tenantSlug: CLIENT.slug, tenantName: "E2E Client", profile: "property-client", clientName: "E2E Client", clientEmail: NEWCOMER, ...base });
  const ownersOwnId = (await asAdmin(OWNER.database, (c) => c.query("select member_id from members where role = 'owner'"))).rows[0].member_id;
  step(`two databases set up; the client's start names its members (owner ${made.members.owner.slice(0, 8)}…, client ${made.members.client.slice(0, 8)}…)`);

  const [ownerPort, clientPort, sitePort, shotPort] = [await freePort(), await freePort(), await freePort(), await freePort()];
  const listening = /listening on 127\.0\.0\.1:\d+ \(API v1 on\)/;
  await start(process.execPath, ["dist/index.js"], runnerEnv(OWNER, ownerPort, { WH_ROLE: "standby", DIRECT_READ: "off", WH_USD_TO_GBP: "0.8" }), RUNNER, listening);
  const clientRunner = await start(process.execPath, ["dist/index.js"], runnerEnv(CLIENT, clientPort, {
    // Started where nothing of the owner's sits beside it, as in the client's image (it refuses to start otherwise).
    WH_ROOT: mkdtempSync(path.join(tmpdir(), "wh-client-root-")),
    WH_TENANT_PROFILE: "property-client", WH_REQUIRE_MEMBER: "1", WH_TENANT_SLUG: CLIENT.slug, WH_TENANT_NAME: "E2E Client", WH_CLIENT_NAME: "E2E Client", WH_CLIENT_EMAIL: NEWCOMER,
  }), RUNNER, listening);
  assert.ok(clientRunner.lines.some((l) => l.startsWith("property: DRY RUN")));
  const siteEnv = {
    PATH: process.env.PATH ?? "", NODE_ENV: "production", HOUSE_SESSION_SECRET: SECRET, HOUSE_OWNER_TENANT: OWNER.slug,
    HOUSE_MEMBERS: JSON.stringify([{ email: OPERATOR, tenant: OWNER.slug, member: ownersOwnId, role: "owner" }, { email: OPERATOR, tenant: CLIENT.slug, member: made.members.owner, role: "owner" }]),
    WH_RUNNER_URL: `http://127.0.0.1:${ownerPort}`, WH_API_TOKEN: OWNER.token,
    [`WH_RUNNER_URL_${CLIENT.slug.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`]: `http://127.0.0.1:${clientPort}`, [`WH_API_TOKEN_${CLIENT.slug.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`]: CLIENT.token,
  };
  await start(process.execPath, [require.resolve("next/dist/bin/next", { paths: [ROOT] }), "start", "-p", String(sitePort), "-H", "127.0.0.1"], siteEnv, ROOT, /Ready in|started server|Local:/i);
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
  const pending = await signIn(NEWCOMER, "E2E Client");
  assert.deepEqual([pending.role, new URL(pending.landed).pathname], ["pending", "/house/pending"]);
  assert.match((await http(pending.cookie, "GET", "/house/pending")).text, /Your account is being set up/);
  for (const page of ["/house/property", "/house"]) assert.equal(new URL((await http(pending.cookie, "GET", page)).location, SITE).pathname, "/house/pending");
  for (const route of ["v1/property/houses", "v1/house", "v1/accounts", "v1/property/summaries"]) assert.equal((await api(pending.cookie, "GET", route)).status, 404, route);
  step("a new sign-up is pending: one holding page, and every request to the proxy is 404");

  // 3. The owner sees the sign-up and approves it onto the client's tenant.
  const owner = makeSession({ email: OPERATOR, member: ownersOwnId, tenant: OWNER.slug, role: "owner" }, { env });
  const asked = (await api(owner, "GET", "v1/accounts")).json.accounts;
  assert.deepEqual(asked.map((a) => [a.email, a.name, a.status, a.verified]), [[NEWCOMER, "E2E Client", "pending", true]]);
  assert.equal((await api(owner, "POST", `v1/accounts/${asked[0].id}/approve`, { tenant: "e2e-nowhere", member: made.members.client })).status, 422);
  assert.equal((await api(owner, "POST", `v1/accounts/${asked[0].id}/approve`, { tenant: CLIENT.slug, member: made.members.client })).status, 200);
  assert.match((await http(owner, "GET", "/house/accounts")).text, /Who has asked to sign in/);
  assert.match((await http(pending.cookie, "GET", "/house/pending")).text, /Your account is ready/);
  step("the owner approved the sign-up onto the client's tenant; the pending page now says to sign in again");

  // 4. The client signs in again and has their room. It is empty until the owner loads a list.
  const client = await signIn(NEWCOMER);
  assert.deepEqual([client.role, new URL(client.landed).pathname, client.identity.tenant, client.identity.member], ["client", "/house/property", CLIENT.slug, made.members.client]);
  assert.deepEqual((await api(client.cookie, "GET", "v1/property/houses")).json.houses, []);
  const fixture = readFileSync(path.join(RUNNER, "test/fixtures/property-list.json"), "utf8");
  assert.equal((await api(client.cookie, "POST", "v1/property/import?version=fixture-v1", fixture)).status, 404, "the import is not the client's");
  const ownerThere = makeSession({ email: OPERATOR, member: made.members.owner, tenant: CLIENT.slug, role: "owner" }, { env });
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
  assert.equal((await api(client.cookie, "POST", "v1/property/templates/letter/preview", {})).json.preview.body.endsWith("Yours sincerely,\n\nE2E Client\nTelephone 07000 000000"), true);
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
      for (const [width, height] of [[390, heights[0]], [1280, heights[1]]]) {
        const out = path.join(SHOTS, `${name}-${width}.png`);
        const url = `http://127.0.0.1:${shotPort}${route}`;
        if (width === 390) {
          const frame = path.join(SHOTS, `.frame-${name}.html`);
          writeFileSync(frame, `<!doctype html><html><body style="margin:0;background:#fff"><iframe src="${url}" width="390" height="${height}" style="border:0;display:block;margin:0 auto"></iframe></body></html>`);
          await run(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1", "--virtual-time-budget=9000", `--window-size=600,${height}`, `--screenshot=${out}`, `file://${frame}`]);
          await run("sips", ["--cropToHeightWidth", String(height), "390", out]);
          await run("rm", ["-f", frame]);
        } else {
          await run(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1", "--virtual-time-budget=9000", `--window-size=${width},${height}`, `--screenshot=${out}`, url]);
        }
      }
    };
    await shoot("running-01-sign-in", "/house/sign-in", null, [760, 800]);
    await shoot("running-02-pending", "/house/pending", pending.cookie, [620, 700]);
    await shoot("running-03-houses", "/house/property", client.cookie, [3300, 1750]);
    await shoot("running-04-deal-sheet-on-market", `/house/property?house=${on[0].id}`, client.cookie, [3100, 2250]);
    await shoot("running-05-deal-sheet-off-market", `/house/property?house=${off[0].id}`, client.cookie, [3600, 2500]);
    await shoot("running-06-offer-draft", `/house/property?house=${on[4].id}`, client.cookie, [3100, 2300]);
    await shoot("running-07-passed", `/house/property?house=${on[3].id}`, client.cookie, [2300, 1500]);
    await shoot("running-08-owner-sign-ups", "/house/accounts", owner, [900, 800]);
    await shoot("running-09-owner-in-client-room", "/house/property", ownerThere, [1500, 1300]);
    await shoot("running-10-templates", "/house/property/templates", client.cookie, [1500, 1250]);
    await shoot("running-11-settings", "/house/property/settings", client.cookie, [3700, 2500]);
    await shoot("running-12-weekly-summary", "/house/property/summary", client.cookie, [1900, 1250]);
    proxy.close();
    step(`screenshots of the running pages written to ${path.relative(ROOT, SHOTS)}`);
  }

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
  assert.equal((await asAdmin(CLIENT.database, (c) => c.query("select count(*)::int as n from approvals"))).rows[0].n, 2, "the pre-flight changed nothing in the client's database");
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
