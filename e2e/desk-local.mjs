// A local end-to-end run of the owner's own desk. Nothing here leaves this machine.
//
//   one real runner set up as the owner's own desk (a Property room with no client: WH_PROPERTY_DESK=1) on a throwaway
//   database, plus the site (a production build, `next start`), on 127.0.0.1. The made-up owner opens their desk, the
//   leads are loaded by the runner's own script, and the desk's list, a grade, a decision and a note are done through
//   the site as a browser would, and read back. Quick checks are answered through the site and read back with the
//   runner's own script (npm run export-checks).
//
// Run from the repository root, after `npm run build` in white-house/runner, `npm run test:house` and `npx next build`:
//
//   DATABASE_URL=postgres://<superuser of a server you can throw away> node e2e/desk-local.mjs [screenshot dir]
//
// E2E_LEADS_FILE names a real leads file to load in place of the made-up ones (its addresses are then in the
// screenshots: keep those out of the repository). With a real file nothing is decided, graded or noted, unless
// E2E_TOUCH=1: the room is left as the file made it.
// E2E_HOLD=<file> keeps the runner and the site up afterwards and writes the site's address and a sign-in link for
// the made-up owner to that file. Stop the process to end it.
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
import { fixtureLead } from "../white-house/runner/test/property-helpers.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const RUNNER = path.join(ROOT, "white-house/runner");
const SHOTS = process.argv[2] ? path.resolve(process.argv[2]) : null;
const REAL = Boolean(process.env.E2E_LEADS_FILE);
const TOUCH = !REAL || process.env.E2E_TOUCH === "1";
const require = createRequire(import.meta.url);
const lib = (name) => require(path.join(ROOT, ".house-test", `${name}.js`));
const { makeSession, makeLinkToken } = lib("houseAuth");

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set: a superuser on a Postgres server you can throw away.");
const adminUrl = (database) => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${database}`; return u.toString(); };
const asAdmin = async (database, fn) => { const c = new pg.Client({ connectionString: adminUrl(database) }); await c.connect(); try { return await fn(c); } finally { await c.end(); } };
const freePort = () => new Promise((resolve) => { const s = netServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

const DESK = { database: "wh_e2e_desk", prefix: "wh_e2edesk", slug: "e2e-desk", tenantId: randomUUID(), token: `e2e-desk-token-${"d".repeat(24)}`, passwords: { agent: "e2e-desk-agent-pw-07", gateway: "e2e-desk-gateway-pw-08", ui: "e2e-desk-ui-pw-00009" } };
const OPERATOR = "operator@e2e-operator.example.test";
const SECRET = `e2e-session-secret-${"c".repeat(24)}`;
const children = [];
const steps = [];
const step = (line) => { steps.push(line); console.log(`ok  ${line}`); };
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

/** Made-up houses for sale with the desk's evidence: two read (one a lot at auction), the rest not. */
function fixtures() {
  const levels = [{ label: "Light works", per_m2: 175, works: 14000, max_price: 120000 }, { label: "Full refurbishment", per_m2: 350, works: 28000, max_price: 108000 }, { label: "Heavy works", per_m2: 525, works: 42000, max_price: 96000 }];
  const profit = [["Light works", 14000, 41000, 0.33, 14000, 68000], ["Full refurbishment", 28000, 27000, 0.2, 0, 54000], ["Heavy works", 42000, 13000, 0.09, -14000, 40000]]
    .map(([label, works, p, ret, low, high]) => ({ label, works, profit: p, ret, low, high, stamp_duty: 5000, legal: 3000, selling: 3600, fees: 0 }));
  const evidence = { most_to_pay_levels: levels, done_up_value: 180000, profit_levels: profit, street: "Fixture Row", street_sales: [{ d: "2025-03", n: "12", p: 175000 }, { d: "2024-06", n: "9", p: 168000 }] };
  const read = { seen: ["A fixture line about the kitchen.", "A fixture line about the bathroom."], seen_note: "From 12 photos on the agent's own listing, read on a fixture day.", seen_level: "Full refurbishment", most_to_pay: 108000 };
  return [
    fixtureLead(0, { market: "on", profit_rating: 4, ...evidence, ...read, price: 95000 }),
    fixtureLead(1, { market: "on", profit_rating: 3, ...evidence, ...read, price: 80000, price_kind: "auction guide", why: ["Auction: Wednesday 9 December 2026, Fixture Auctions.", "Viewing: Open viewing, a fixture time.", "Buyer's fees: A fixture charge of £1,800."] }),
    fixtureLead(2, { market: "on", profit_rating: 3, ...evidence, most_to_pay: 108000, price: 99000 }),
    fixtureLead(3, { market: "on", profit_rating: 3, done_up_value: 150000, most_to_pay: 90000, price: 85000 }),
    // An auction lot nobody could see inside, its size the agent's own: its quick checks ask the works, the flags, the floor area and the legal pack.
    fixtureLead(6, { market: "on", profit_rating: 3, ...evidence, price: 70000, price_kind: "auction guide", why: ["Auction: Thursday 17 December 2026, Fixture Auctions."],
      cautions: ["Open question: we hold no energy certificate for this house, so the size is the agent's own figure. Check the floorplan before relying on the numbers."] }),
    // A 2 that a quick look could lift: on the desk for its quick checks only.
    fixtureLead(7, { market: "on", profit_rating: 2, num: "", profit_basis: "Would clear your return on the agent's size, but the listing has no house number, so nothing is checked against its records.", ...evidence, price: 90000 }),
    fixtureLead(4, { market: "on", profit_rating: 2, price: 120000 }),
    fixtureLead(5, { market: "on", profit_rating: 1, price: 140000 }),
    // An auction lot that did not sell, offered since at a price under our ceiling: on the Unsold tab only.
    fixtureLead(8, { market: "on", profit_rating: 3, ...evidence, ...read, price: 100000, price_kind: "auction guide", why: ["Auction: Wednesday 9 December 2026, Fixture Auctions."],
      cautions: ["A fixture caution about the legal pack."],
      unsold: { auction_date: "2026-12-09", read_on: "2026-12-09", note: "lot page: 'Unsold, but is available at £100,000'", available: 100000, guide: 90000, ceiling: 108000, rating: 3,
        level: "Full refurbishment", done_up: 180000, predicted: "2026-12-08T12:27", works: 28000, fees: 1800, room: 8000, room_pct: 7, matches: true, open_questions: [] } }),
    // Rated 1 only because it needs 12% off: on the offer list.
    fixtureLead(9, { market: "on", profit_rating: 1, profit_basis: "Needs about 12% off at a full refurbishment.", most_to_pay: 88000, price: 100000 }),
  ];
}

async function main() {
  for (const needed of [path.join(RUNNER, "dist/index.js"), path.join(ROOT, ".house-test/houseAuth.js"), path.join(ROOT, ".next/BUILD_ID")]) {
    if (!existsSync(needed)) throw new Error(`not built: ${path.relative(ROOT, needed)} (see the top of this file)`);
  }
  await drop(DESK);
  await asAdmin("postgres", (c) => c.query(`create database ${DESK.database}`));
  const made = await bootstrap({ adminUrl: adminUrl(DESK.database), passwords: DESK.passwords, rolePrefix: DESK.prefix, tenantId: DESK.tenantId, tenantSlug: DESK.slug, tenantName: "E2E Desk", profile: "property-client", desk: true, ownerName: "E2E Operator", ownerEmail: OPERATOR });
  assert.equal(made.members.client, null, "a desk has no client");
  const members = (await asAdmin(DESK.database, (c) => c.query("select role, may_approve from members"))).rows;
  assert.deepEqual(members, [{ role: "owner", may_approve: true }]);
  step("the desk's database is set up: one member, the owner, who may approve; no client");

  const [deskPort, sitePort, shotPort, nobodyPort] = [await freePort(), await freePort(), await freePort(), await freePort()];
  const server = new URL(process.env.DATABASE_URL);
  const runner = await start(process.execPath, ["dist/index.js"], {
    PATH: process.env.PATH ?? "", HOST: "127.0.0.1", PORT: String(deskPort), DATABASE_HOST: server.hostname, DATABASE_PORT: server.port || "5432", DATABASE_NAME: DESK.database,
    WH_DB_ROLE_PREFIX: DESK.prefix, WH_DB_PASSWORD_AGENT: DESK.passwords.agent, WH_DB_PASSWORD_GATEWAY: DESK.passwords.gateway, WH_DB_PASSWORD_UI: DESK.passwords.ui,
    WH_TENANT_ID: DESK.tenantId, WH_API_TOKEN: DESK.token, WH_ROOT: mkdtempSync(path.join(tmpdir(), "wh-desk-root-")),
    WH_TENANT_PROFILE: "property-client", WH_PROPERTY_DESK: "1", WH_REQUIRE_MEMBER: "1", WH_TENANT_SLUG: DESK.slug, WH_TENANT_NAME: "E2E Desk",
  }, RUNNER, /listening on 127\.0\.0\.1:\d+ \(API v1 on\)/);
  assert.ok(runner.lines.some((l) => l.startsWith("property: DRY RUN")));
  const key = DESK.slug.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const siteEnv = {
    PATH: process.env.PATH ?? "", NODE_ENV: "production", HOUSE_SESSION_SECRET: SECRET, HOUSE_OWNER_TENANT: "e2e-owner", HOUSE_DESK_TENANT: DESK.slug,
    HOUSE_MEMBERS: JSON.stringify([{ email: OPERATOR, tenant: "e2e-owner", member: null, role: "owner" }, { email: OPERATOR, tenant: DESK.slug, member: made.members.owner, role: "owner" }]),
    // The owner's own runner is not part of this run: nothing here asks it anything.
    WH_RUNNER_URL: `http://127.0.0.1:${nobodyPort}`, WH_API_TOKEN: `e2e-owner-token-${"a".repeat(24)}`,
    [`WH_RUNNER_URL_${key}`]: `http://127.0.0.1:${deskPort}`, [`WH_API_TOKEN_${key}`]: DESK.token,
  };
  await start(process.execPath, [require.resolve("next/dist/bin/next", { paths: [ROOT] }), "start", "-p", String(sitePort), "-H", "127.0.0.1"], siteEnv, ROOT, /Ready in|started server|Local:/i);
  const SITE = `http://127.0.0.1:${sitePort}`;
  step("the desk's runner (dry run, no client) and the site are up");

  const http = async (cookie, method, route, body) => {
    const res = await fetch(`${SITE}${route}`, {
      method, redirect: "manual",
      headers: { ...(cookie ? { cookie: `wh_session=${cookie}` } : {}), ...(method === "POST" ? { origin: SITE, "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text, location: res.headers.get("location") };
  };
  const api = (cookie, method, route, body) => http(cookie, method, `/api/house/${route}`, body);
  const me = makeSession({ email: OPERATOR, member: made.members.owner, tenant: DESK.slug, role: "owner" }, { env: siteEnv });

  assert.equal((await http(null, "GET", "/house/property")).status, 307);
  assert.equal((await api(null, "GET", "v1/property/desk")).status, 401);
  step("signed out: the room redirects to sign-in and the proxy answers 401");

  // The leads, loaded by the runner's own script.
  const leadsFile = REAL ? path.resolve(process.env.E2E_LEADS_FILE) : path.join(mkdtempSync(path.join(tmpdir(), "wh-e2e-desk-")), "leads.json");
  if (!REAL) writeFileSync(leadsFile, JSON.stringify(fixtures()));
  const fileLeads = JSON.parse(readFileSync(leadsFile, "utf8"));
  const loaded = await new Promise((resolve) => {
    const child = spawn(process.execPath, ["dist/import-leads.js", "--file", leadsFile, "--version", "e2e-desk-v1", "--member", made.members.owner, "--url", `http://127.0.0.1:${deskPort}`], { cwd: RUNNER, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "", WH_API_TOKEN: DESK.token } });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { out += c; });
    child.on("exit", (code) => resolve({ code, out }));
  });
  assert.equal(loaded.code, 0, loaded.out.slice(-600));
  // Rated 3 or more, and the 2s a quick look could lift (the runner's own words).
  // 10 Dec 2026: also every auction lot put back after it did not sell, and each house rated 1 only for up to 15% off (the offer list).
  const wanted = fileLeads.filter((l) => l.market === "on" && (l.profit_rating >= 3 || (l.profit_rating === 2 && /no house number|different size|no energy certificate/.test(l.profit_basis))
    || l.unsold || (l.profit_rating === 1 && /^(Needs about|Photos read: it needs about) ([0-9]|1[0-5])% off/.test(l.profit_basis)))).length;
  const desk = (await api(me, "GET", "v1/property/desk")).json;
  assert.deepEqual([desk.total, desk.shown], [wanted, Math.min(wanted, 600)]);
  step(`${fileLeads.length} leads loaded by the runner's script; the desk lists the ${wanted} for sale rated 3 or more for profit, or 2 and a quick look away, or unsold at auction, or on the offer list`);

  const page = await http(me, "GET", "/house/property");
  assert.equal(page.status, 200);
  for (const word of ["Desk", "Unsold", "Leads", "Pipeline", "Settings"]) assert.ok(page.text.includes(`>${word}<`), `the desk's room has a ${word} tab`);
  assert.ok(!page.text.includes(">Today<") && !page.text.includes(">Inbox<"), "and not the tabs of a client's room");
  assert.equal((await api(me, "POST", "v1/property/area", { area: "Sourcing desk" })).status, 200);
  step("the owner's desk opens with its own tabs; the room is named beside the wordmark");

  const first = desk.houses[0];
  if (TOUCH) {
    assert.deepEqual((await api(me, "POST", `v1/property/houses/${first.id}/grade`, { level: "heavy" })).json.grade.level, "heavy");
    assert.equal((await api(me, "POST", `v1/property/houses/${first.id}/note`, { note: "A fixture note." })).status, 200);
    assert.equal((await api(me, "POST", `v1/property/houses/${first.id}/decision`, { decision: "interested" })).status, 200);
    const second = desk.houses[1];
    if (second) assert.equal((await api(me, "POST", `v1/property/houses/${second.id}/decision`, { decision: "pass", reason: "A fixture reason." })).status, 200);
    const again = (await api(me, "GET", "v1/property/desk")).json;
    const one = again.houses.find((h) => h.id === first.id);
    assert.deepEqual([one.grade, one.decision, one.hasNote], ["heavy", "interested", true]);
    if (second) assert.deepEqual([again.houses.find((h) => h.id === second.id).decision, again.houses.find((h) => h.id === second.id).passReason], ["pass", "A fixture reason."]);
    const stages = (await api(me, "GET", "v1/property/pipeline")).json.stages;
    assert.ok(stages.find((s) => s.stage === "interested").houses.some((h) => h.id === first.id), "a house worth a viewing is in the pipeline");
    assert.equal((await api(me, "POST", `v1/property/houses/${first.id}/grade`, { level: "none" })).json.grade, null);
    assert.equal((await api(me, "POST", `v1/property/houses/${first.id}/grade`, { level: "full" })).status, 200);
    step("through the site, as the owner: a grade given, changed and taken back; a note; worth a viewing (in the pipeline); not a deal with its reason");

    // Quick checks, through the site: tap answers on the unread auction lot, "already done up" on the 2, and the read-back.
    const lot = again.houses.find((h) => h.lead.price_kind === "auction guide" && (h.lead.seen ?? []).length === 0);
    const two = again.houses.find((h) => h.lead.profit_rating === 2);
    assert.deepEqual((await api(me, "POST", `v1/property/houses/${lot.id}/checks`, { status: "yes", flags: ["flat_roof"] })).json.checks.answers, { status: "yes", flags: ["flat_roof"] });
    assert.equal((await api(me, "POST", `v1/property/houses/${lot.id}/checks`, { colour: "red" })).status, 422);
    assert.equal((await api(me, "POST", `v1/property/houses/${two.id}/checks`, { status: "under_offer", number: "7" })).status, 200);
    assert.equal((await api(me, "GET", "v1/property/checks")).status, 404, "the read-back is never asked through the site");
    const out = path.join(mkdtempSync(path.join(tmpdir(), "wh-e2e-checks-")), "checks_answers.json");
    const pulled = await new Promise((resolve) => {
      const child = spawn(process.execPath, ["dist/export-checks.js", "--url", `http://127.0.0.1:${deskPort}`, "--member", made.members.owner, "--out", out], { cwd: RUNNER, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "", WH_API_TOKEN: DESK.token } });
      let said = "";
      child.stdout.on("data", (c) => { said += c; });
      child.stderr.on("data", (c) => { said += c; });
      child.on("exit", (code) => resolve({ code, said }));
    });
    assert.equal(pulled.code, 0, pulled.said);
    assert.ok(!pulled.said.includes(DESK.token), "the token is never printed");
    const file = JSON.parse(readFileSync(out, "utf8"));
    const back = new Map(file.houses.map((h) => [h.id, h]));
    assert.deepEqual([back.get(lot.id).answers, back.get(two.id).answers, back.get(first.id).answers.works, back.get(first.id).note], [{ status: "yes", flags: ["flat_roof"] }, { status: "under_offer", number: "7" }, "full", "A fixture note."]);
    step("quick checks answered through the site, and read back by the runner's own script with its token (never printed); the read-back is not reachable through the site");

    // Unsold: buy now. A lot marked offered through the site, then passed, then cleared.
    const sold = again.houses.find((h) => h.lead.unsold);
    assert.ok(sold, "an unsold lot is on the desk's list");
    assert.deepEqual((await api(me, "POST", `v1/property/houses/${sold.id}/checks`, { offer: "offered" })).json.checks.answers, { offer: "offered" });
    assert.deepEqual((await api(me, "POST", `v1/property/houses/${sold.id}/checks`, { offer: "passed" })).json.checks.answers, { offer: "passed" });
    assert.equal((await api(me, "POST", `v1/property/houses/${sold.id}/checks`, { offer: null })).json.checks, null);
    assert.ok(again.houses.some((h) => h.lead.profit_rating === 1 && /% off/.test(h.lead.profit_basis)), "a house on the offer list is on the desk's list");
    step("an unsold lot marked offered, then passed, then cleared, through the site; the offer list's house is there too");
  }
  assert.equal((await http(me, "GET", "/house/property?tab=unsold")).status, 200);
  step("the Unsold tab opens");
  // The desk is the owner's own: an owner's session on the owner's own house is given nothing of it.
  const atHome = makeSession({ email: OPERATOR, member: null, tenant: "e2e-owner", role: "owner" }, { env: siteEnv });
  assert.equal((await api(atHome, "GET", "v1/property/desk")).status, 404);
  step("the same owner on their own house is answered 404 for the desk's routes");

  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    const proxy = createServer(async (req, res) => {
      try {
        if (req.url.startsWith("/__frame")) {
          const q = new URL(req.url, "http://frame").searchParams;
          res.writeHead(200, { "content-type": "text/html" });
          return res.end(`<!doctype html><html><body style="margin:0;background:#fff"><iframe src="${q.get("u")}" width="390" height="${Number(q.get("h"))}" style="border:0;display:block;margin:0 auto"></iframe></body></html>`);
        }
        const upstream = await fetch(`${SITE}${req.url}`, { headers: { cookie: `wh_session=${me}`, accept: req.headers.accept ?? "*/*" }, redirect: "manual" });
        const headers = {};
        for (const name of ["content-type", "location"]) if (upstream.headers.get(name)) headers[name] = upstream.headers.get(name).replace(SITE, `http://127.0.0.1:${shotPort}`);
        res.writeHead(upstream.status, headers);
        res.end(Buffer.from(await upstream.arrayBuffer()));
      } catch { res.writeHead(502); res.end(); }
    });
    await new Promise((resolve) => proxy.listen(shotPort, "127.0.0.1", resolve));
    const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const run = (command, args) => new Promise((resolve) => { const c = spawn(command, args, { stdio: "ignore" }); const t = setTimeout(() => c.kill("SIGKILL"), 60_000); c.on("exit", () => { clearTimeout(t); resolve(); }); });
    const shoot = async (name, route, heights) => {
      for (const [width, height] of [[390, heights[0]], [1440, heights[1]]]) {
        const out = path.join(SHOTS, `${name}-${width}.png`);
        if (width === 390) {
          await run(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1", "--virtual-time-budget=15000", `--window-size=600,${height}`, `--screenshot=${out}`, `http://127.0.0.1:${shotPort}/__frame?h=${height}&u=${encodeURIComponent(route)}`]);
          await run("sips", ["--cropToHeightWidth", String(height), "390", out]);
        } else {
          await run(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1", "--virtual-time-budget=15000", `--window-size=${width},${height}`, `--screenshot=${out}`, `http://127.0.0.1:${shotPort}${route}`]);
        }
      }
    };
    const now = (await api(me, "GET", "v1/property/desk")).json.houses;
    const pick = (test) => now.find(test) ?? null;
    const shots = [
      ["desk-01-open", "/house/property", null],
      ["desk-02-auction-read", null, pick((h) => h.lead.price_kind === "auction guide" && (h.lead.seen ?? []).length > 0 && h.decision === null)],
      ["desk-03-for-sale-read", null, pick((h) => h.lead.price_kind !== "auction guide" && (h.lead.seen ?? []).length > 0 && h.decision === null)],
      ["desk-04-for-sale-unread", null, pick((h) => h.lead.price_kind !== "auction guide" && (h.lead.seen ?? []).length === 0 && h.decision === null)],
      ["desk-05-auction-unread", null, pick((h) => h.lead.price_kind === "auction guide" && (h.lead.seen ?? []).length === 0 && h.decision === null)],
      ["desk-06-shortlisted", null, pick((h) => h.decision === "interested")],
      // Quick checks: an unread lot with some answered, and a 2 a quick look could lift (the Quick checks list).
      ["desk-10-quick-checks-lot", null, pick((h) => h.lead.price_kind === "auction guide" && (h.lead.seen ?? []).length === 0 && h.decision === null && h.checks)],
      ["desk-11-quick-checks-list", null, pick((h) => h.lead.profit_rating === 2 && h.decision === null)],
    ];
    for (const [name, route, house] of shots) {
      if (!route && !house) continue;
      await shoot(name, route ?? `/house/property?tab=desk&house=${house.id}`, [6400, 2600]);
    }
    const forDeal = pick((h) => (h.lead.seen ?? []).length > 0 && (h.lead.profit_levels ?? []).length > 0 && h.lead.seen_level);
    if (forDeal) {
      const deal = await http(me, "GET", `/house/property/deal?house=${forDeal.id}`);
      assert.equal(deal.status, 200);
      await shoot("desk-09-deal-sheet", `/house/property/deal?house=${forDeal.id}`, [3600, 1900]);
    }
    await shoot("desk-07-leads-tab", "/house/property?tab=leads", [5200, 2400]);
    await shoot("desk-12-unsold", "/house/property?tab=unsold", [16000, 11000]);
    const unsoldDeal = pick((h) => h.lead.unsold?.matches && h.lead.unsold.available !== null && (h.lead.seen ?? []).length > 0);
    if (unsoldDeal) await shoot("desk-13-unsold-deal-sheet", `/house/property/deal?house=${unsoldDeal.id}`, [3600, 1900]);
    await shoot("desk-08-pipeline", "/house/property?tab=pipeline", [2400, 1600]);
    proxy.close();
    step(`screenshots written to ${SHOTS}`);
  }

  if (process.env.E2E_HOLD) {
    const link = `${SITE}/api/house-auth/verify?t=${encodeURIComponent(makeLinkToken({ email: OPERATOR, member: made.members.owner, tenant: DESK.slug, role: "owner" }, { env: siteEnv }))}`;
    writeFileSync(path.resolve(process.env.E2E_HOLD), JSON.stringify({ site: SITE, room: `${SITE}/house/property`, link, pid: process.pid }));
    step(`holding: the site is up at ${SITE}; the sign-in link for the made-up owner is in the hold file. Stop this process to shut it down.`);
    await new Promise(() => {});
  }
}

let failed = null;
try {
  await main();
} catch (err) {
  failed = err;
}
for (const child of children) { child.removeAllListeners("exit"); child.kill("SIGTERM"); }
await new Promise((resolve) => setTimeout(resolve, 500));
await drop(DESK).catch(() => undefined);
if (failed) { console.error(`FAILED after ${steps.length} steps: ${failed.stack ?? failed}`); process.exit(1); }
console.log(`\nthe desk, end to end: ${steps.length} steps passed. The throwaway database was dropped.`);
process.exit(0);
