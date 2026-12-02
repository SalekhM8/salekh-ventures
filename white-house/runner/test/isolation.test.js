// The isolation test, runner side (CLIENT_TENANT_PLAN.md, "The isolation test", items 3, 4, 5 and 7).
// Two real runner processes, each on its own throwaway database: one set up as the owner's house, one as a client's.
// The site's part (items 1, 2 and 6: the session, the routing, the image) is tested with the site.
//
// Every name, address, token and figure here is a TEST FIXTURE. Nothing here is the owner's or any client's.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { adminUrl, serverUrl } from "./helpers.js";
import { FIXTURE_LIST, openClientDb } from "./property-helpers.js";
import { ADMIN_ONLY_ENV, bootstrap } from "../dist/bootstrap.js";
import { ownerMailboxFromEnv } from "../dist/control/connectors/mailbox.js";
import { OWNER_ONLY_ENV } from "../dist/profile.js";
import { clientMailboxFromEnv } from "../dist/property/connect.js";
import { serverEnv } from "../dist/start.js";

const RUNNER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MARKER = "MARKER-OWNER-7f3a91c2"; // stands for anything of the owner's that a client must never see
const OWNER_WORDS = /roots|mastore|twilight|salekh-ventures|MARKER-OWNER/i;

const OWNER = {
  database: "wh_iso_owner", prefix: "wh_isoowner", tenantId: randomUUID(), token: `fixture-owner-token-${"a".repeat(24)}`,
  passwords: { agent: "fixture-owner-agent-pw-1", gateway: "fixture-owner-gateway-pw-2", ui: "fixture-owner-ui-pw-3" },
};
const CLIENT = {
  database: "wh_iso_client", prefix: "wh_isoclient", tenantId: randomUUID(), token: `fixture-client-token-${"b".repeat(24)}`,
  passwords: { agent: "fixture-client-agent-pw-4", gateway: "fixture-client-gateway-pw-5", ui: "fixture-client-ui-pw-6" },
};
const asAdmin = async (database, fn) => {
  const c = new pg.Client({ connectionString: adminUrl(database) });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
};
const rowsOf = (side, sql, params = []) => asAdmin(side.database, async (c) => (await c.query(sql, params)).rows);
const dropSide = (side) => asAdmin("postgres", async (c) => {
  await c.query(`drop database if exists ${side.database} with (force)`);
  for (const role of ["agent", "gateway", "ui"]) await c.query(`drop role if exists ${side.prefix}_${role}`);
});
const loginUrl = (side, role, database = side.database, password = side.passwords[role]) => {
  const url = new URL(serverUrl());
  url.username = `${side.prefix}_${role}`;
  url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
};
const freePort = () => new Promise((resolve) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

/** The environment a runner process is given: exactly these variables and no others. Nothing is inherited. */
function envFor(side, port, extra) {
  const server = new URL(serverUrl());
  return {
    PATH: process.env.PATH ?? "", HOST: "127.0.0.1", PORT: String(port),
    DATABASE_HOST: server.hostname, DATABASE_PORT: server.port || "5432", DATABASE_NAME: side.database, WH_DB_ROLE_PREFIX: side.prefix,
    WH_DB_PASSWORD_AGENT: side.passwords.agent, WH_DB_PASSWORD_GATEWAY: side.passwords.gateway, WH_DB_PASSWORD_UI: side.passwords.ui,
    WH_TENANT_ID: side.tenantId, WH_API_TOKEN: side.token, ...extra,
  };
}
const OWNER_ENV = { WH_ROLE: "standby", DIRECT_READ: "off", WH_USD_TO_GBP: "0.8" }; // a standby: it starts nothing and sends nothing
/** Where a client's runner is started: a folder with nothing of the owner's beside it, as in the client's image. */
const EMPTY_ROOT = mkdtempSync(path.join(tmpdir(), "wh-client-root-"));
const CLIENT_ENV = {
  WH_ROOT: EMPTY_ROOT,
  WH_TENANT_PROFILE: "property-client", WH_REQUIRE_MEMBER: "1", WH_TENANT_SLUG: "fixture-isoclient", WH_TENANT_NAME: "Fixture Iso Client",
  WH_CLIENT_NAME: "Fixture Client", WH_CLIENT_EMAIL: "client@fixture-client.example.test",
};

const children = [];
/** Start dist/index.js with exactly `env`. Resolves when it listens, or with its exit code if it stops first. */
function startRunner(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["dist/index.js"], { cwd: RUNNER_DIR, env, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    const lines = [];
    const take = (chunk) => {
      for (const line of String(chunk).split("\n").filter(Boolean)) lines.push(line);
      if (lines.some((l) => /listening on 127\.0\.0\.1:\d+ \(API v1 on\)/.test(l))) resolve({ child, lines, exit: null, base: `http://127.0.0.1:${env.PORT}` });
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("exit", (code) => resolve({ child, lines, exit: code, base: null }));
  });
}
const call = async (base, token, route, { member, method = "GET", body } = {}) => {
  const res = await fetch(`${base}${route}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(member ? { "x-wh-member": member } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text };
};

let owner; // the owner's runner process
let client; // the client's runner process
let ids; // the made-up ids on each side

before(async () => {
  await dropSide(OWNER);
  await dropSide(CLIENT);
  for (const side of [OWNER, CLIENT]) await asAdmin("postgres", (c) => c.query(`create database ${side.database}`));
  // The owner's house, with the default profile, its database closed to every login but its own (WH_DB_LOCK).
  await bootstrap({
    adminUrl: adminUrl(OWNER.database), passwords: OWNER.passwords, rolePrefix: OWNER.prefix, tenantId: OWNER.tenantId, tenantSlug: "fixture-isoowner", tenantName: "Fixture Iso Owner",
    ownerName: "Fixture Operator", ownerEmail: "operator@fixture-operator.example.test", lockDatabase: true,
  });
  // The client's, with the property-client profile (which closes its database by itself).
  await bootstrap({
    adminUrl: adminUrl(CLIENT.database), passwords: CLIENT.passwords, rolePrefix: CLIENT.prefix, tenantId: CLIENT.tenantId, tenantSlug: CLIENT_ENV.WH_TENANT_SLUG, tenantName: CLIENT_ENV.WH_TENANT_NAME,
    ownerName: "Fixture Operator", ownerEmail: "operator@fixture-operator.example.test", profile: "property-client", clientName: CLIENT_ENV.WH_CLIENT_NAME, clientEmail: CLIENT_ENV.WH_CLIENT_EMAIL,
  });
  // Marker rows in the owner's database: a floor (the seed's own "roots" floor), a metric and a piece of work that names the marker.
  const floor = (await rowsOf(OWNER, "select business_id from businesses where slug = 'roots'"))[0].business_id;
  await rowsOf(OWNER, "insert into metrics (tenant_id, business_id, metric, value, metric_date, source, metric_window) values ($1, $2, $3, 1, '2026-12-01', 'test fixture', '7d')", [OWNER.tenantId, floor, MARKER]);
  const output = (await rowsOf(OWNER, "insert into outputs (tenant_id, business_id, department, title, body) values ($1, $2, 'data', $3, $4) returning output_id", [OWNER.tenantId, floor, `${MARKER} title`, `${MARKER} body`]))[0].output_id;
  const member = async (side, role) => (await rowsOf(side, "select member_id from members where role = $1", [role]))[0].member_id;
  ids = { ownerOutput: output, ownersOwner: await member(OWNER, "owner"), clientsOwner: await member(CLIENT, "owner"), client: await member(CLIENT, "approver") };
  owner = await startRunner(envFor(OWNER, await freePort(), OWNER_ENV));
  client = await startRunner(envFor(CLIENT, await freePort(), CLIENT_ENV));
});
after(async () => {
  for (const child of children) child.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 200));
  await dropSide(OWNER);
  await dropSide(CLIENT);
});

test("both runners are up, each on its own database: the owner's shows the owner's floors, the client's shows one Property room and dry run", async () => {
  assert.equal(owner.exit, null, owner.lines.join("\n"));
  assert.equal(client.exit, null, client.lines.join("\n"));
  const house = await call(owner.base, OWNER.token, "/v1/house");
  assert.equal(house.status, 200);
  assert.ok(JSON.parse(house.text).rooms.some((r) => r.id === "roots:data"));
  const theirs = await call(client.base, CLIENT.token, "/v1/house", { member: ids.client });
  assert.equal(theirs.status, 200);
  assert.deepEqual(JSON.parse(theirs.text).rooms.map((r) => r.id), ["fixture-isoclient-property:property"]);
  assert.ok(client.lines.some((l) => /^property: DRY RUN\. Nothing can be sent or posted/.test(l)), client.lines.join("\n"));
  assert.ok(!client.lines.some((l) => /owner mailbox|TEST_MAILBOX|GOOGLE_PLACES|PostHog|search tool/i.test(l)), "the client's runner says nothing about the owner's connectors: it never looks for them");
  // Nothing either process printed holds a token or a password.
  const printed = [...owner.lines, ...client.lines].join("\n");
  for (const secret of [OWNER.token, CLIENT.token, ...Object.values(OWNER.passwords), ...Object.values(CLIENT.passwords)]) assert.ok(!printed.includes(secret));
});

test("item 3, the runners: each rejects the other's token; the client's runner has nothing of the owner's to give, by any id or path", async () => {
  // Tokens. A right member with the wrong service's token is still nobody.
  assert.equal((await call(owner.base, CLIENT.token, "/v1/house")).status, 401);
  assert.equal((await call(client.base, OWNER.token, "/v1/house", { member: ids.client })).status, 401);
  assert.equal((await call(client.base, OWNER.token, "/v1/property/houses", { member: ids.clientsOwner })).status, 401);
  // Members. The owner's own member id (from the owner's database) is nobody on the client's runner.
  assert.equal((await call(client.base, CLIENT.token, "/v1/house", { member: ids.ownersOwner })).status, 401);
  assert.equal((await call(client.base, CLIENT.token, "/v1/house")).status, 401, "and a call that names nobody goes no further");

  // The owner's output is there on the owner's runner, and simply not found on the client's.
  const there = await call(owner.base, OWNER.token, `/v1/outputs/${ids.ownerOutput}`);
  assert.equal(there.status, 200);
  assert.match(there.text, new RegExp(MARKER));
  const asked = [];
  const ask = async (route, opts = {}) => { const r = await call(client.base, CLIENT.token, route, { member: ids.client, ...opts }); asked.push(r); return r; };
  assert.equal((await ask(`/v1/outputs/${ids.ownerOutput}`)).status, 404);
  // The owner's rooms, by id, on every route that takes a room.
  for (const room of ["roots:data", "salekh-ventures:outreach", "mastore:research", "twilight:creative"]) {
    for (const route of ["approvals", "enquiries", "replies", "calls", "followups", "plans"]) assert.equal((await ask(`/v1/rooms/${room}/${route}`)).status, 404, `${room}/${route}`);
    assert.equal((await ask(`/v1/rooms/${room}/run`, { method: "POST", body: {} })).status, 404, `${room}/run`);
    assert.equal((await ask(`/v1/rooms/${room}/acknowledge`, { method: "POST", body: {} })).status, 404);
    assert.equal((await ask(`/v1/rooms/${room}/followup-rung`, { method: "POST", body: { rung: 3 } })).status, 404);
  }
  // Everything the client's runner will say to the client, and to the owner signed in on the client's tenant.
  for (const member of [ids.client, ids.clientsOwner]) {
    for (const route of ["/v1/house", "/v1/property/houses", "/v1/property/summaries", "/v1/instructions", `/v1/property/houses/${randomUUID()}`, `/v1/prospects/${randomUUID()}/plan`]) await ask(route, { member });
  }
  await ask("/v1/property/import?version=fixture-v1", { method: "POST", body: FIXTURE_LIST, member: ids.clientsOwner });
  assert.equal(JSON.parse((await ask("/v1/property/houses")).text).houses.length, 18);
  for (const r of asked) assert.ok(!OWNER_WORDS.test(r.text), `a response from the client's runner names something of the owner's: ${r.text.slice(0, 120)}`);
  // And the other way: the owner's runner has no Property room and none of the client's houses.
  for (const route of ["/v1/property/houses", "/v1/property/decisions", "/v1/property/summaries"]) assert.equal((await call(owner.base, OWNER.token, route)).status, 404);
  assert.equal((await rowsOf(OWNER, "select count(*)::int as n from properties"))[0].n, 0);
  assert.ok(!/Fixture \w+ Row/.test((await call(owner.base, OWNER.token, "/v1/house")).text));
});

test("item 4, the databases: neither side's logins can connect to the other's database, with their own password or the other side's", async () => {
  const connect = async (url) => {
    const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
    try { await c.connect(); await c.query("select 1"); return "connected"; } catch (err) { return err.code ?? "refused"; } finally { await c.end().catch(() => undefined); }
  };
  for (const role of ["agent", "gateway", "ui"]) {
    assert.equal(await connect(loginUrl(CLIENT, role)), "connected", `the client's ${role} login reaches its own database`);
    assert.equal(await connect(loginUrl(OWNER, role)), "connected", `the owner's ${role} login reaches its own database`);
    // 42501: permission denied for the database. 28P01: the password is not that login's.
    assert.equal(await connect(loginUrl(CLIENT, role, OWNER.database)), "42501", `the client's ${role} login must not reach the owner's database`);
    assert.equal(await connect(loginUrl(CLIENT, role, OWNER.database, OWNER.passwords[role])), "28P01");
    assert.equal(await connect(loginUrl(OWNER, role, CLIENT.database)), "42501", `the owner's ${role} login must not reach the client's database`);
    assert.equal(await connect(loginUrl(OWNER, role, CLIENT.database, CLIENT.passwords[role])), "28P01");
  }
  // No login of either side has any power beyond its one White House role.
  const powers = await asAdmin("postgres", async (c) => (await c.query(
    "select rolname from pg_roles where (rolname like $1 or rolname like $2) and (rolsuper or rolcreaterole or rolcreatedb or rolbypassrls or rolreplication)", [`${OWNER.prefix}%`, `${CLIENT.prefix}%`])).rows);
  assert.deepEqual(powers, []);
  // The client's database holds exactly one tenant, and it is the client's.
  assert.deepEqual(await rowsOf(CLIENT, "select tenant_id, slug from tenants"), [{ tenant_id: CLIENT.tenantId, slug: "fixture-isoclient" }]);
  assert.equal((await rowsOf(CLIENT, "select count(*)::int as n from outputs where body like $1 or title like $1", [`%${MARKER}%`]))[0].n, 0);
  assert.equal((await rowsOf(CLIENT, "select count(*)::int as n from metrics"))[0].n, 0);
  // (Row level security between two tenants in ONE database, with the four new tables, is security.test.js: kept as defence in depth.)
});

test("item 5, credentials: the client's process is given none of the owner's variables, refuses to start if it finds one, and builds no mailbox in dry run", async () => {
  const given = envFor(CLIENT, 1, CLIENT_ENV);
  // Names only. What the client's runner was started with above:
  const names = Object.keys(given).sort();
  assert.deepEqual(names.filter((n) => OWNER_ONLY_ENV.includes(n) || n.startsWith("ANTHROPIC_API_KEY") || n.startsWith("TEST_MAILBOX") || n.startsWith("OWNER_") || n.startsWith("POSTHOG")), []);
  // What the image's start step hands the server never includes the database owner's way in.
  const handed = serverEnv({ ...given, DATABASE_URL_ADMIN: "postgres://fixture", DATABASE_URL: "postgres://fixture", PGPASSWORD: "fixture", WH_BOOTSTRAP: "1" });
  assert.deepEqual(Object.keys(handed).filter((n) => ADMIN_ONLY_ENV.includes(n) || n === "WH_BOOTSTRAP"), []);

  // The start-up guard: any one of the owner's variables, and the client's runner does not start. The line names it and not its value.
  // (Two of them here, with a real process each; every variable on the list is checked one by one in client-tenant.test.js.)
  for (const [name, value] of [["GOOGLE_PLACES_API_KEY", "fixture-secret-places"], ["ANTHROPIC_API_KEY_SALEKH", "fixture-secret-model-key"]]) {
    const refused = await startRunner(envFor(CLIENT, await freePort(), { ...CLIENT_ENV, [name]: value }));
    assert.equal(refused.exit, 1, name);
    assert.ok(refused.lines.some((l) => l.startsWith("NOT STARTED: this is a client's service") && l.includes(name)), refused.lines.join("\n"));
    assert.ok(!refused.lines.join("\n").includes(value), "the value is never printed");
  }
  // Nor from an image that carries the owner's folders (here: started in the repository itself, where they are).
  const { WH_ROOT: _root, ...inTheRepo } = CLIENT_ENV;
  const wrongImage = await startRunner(envFor(CLIENT, await freePort(), inTheRepo));
  assert.equal(wrongImage.exit, 1);
  assert.ok(wrongImage.lines.some((l) => l.startsWith("NOT STARTED: this is a client's service") && /the owner's folders are in this image \(businesses, agents/.test(l)), wrongImage.lines.join("\n"));
  // Nor without being told who is signed in, with a mode that is not exactly dry_run or live.
  const { WH_REQUIRE_MEMBER: _left, ...noMember } = CLIENT_ENV;
  const wrong = await startRunner(envFor(CLIENT, await freePort(), { ...noMember, WH_PROPERTY_MODE: "live" }));
  assert.equal(wrong.exit, 1);
  assert.ok(wrong.lines.some((l) => l.startsWith("NOT STARTED: this is a client's service") && l.includes("WH_REQUIRE_MEMBER must be 1")), wrong.lines.join("\n"));
  const wrongMode = await startRunner(envFor(CLIENT, await freePort(), { ...CLIENT_ENV, WH_PROPERTY_MODE: "Live" }));
  assert.equal(wrongMode.exit, 1);
  assert.ok(wrongMode.lines.some((l) => /WH_PROPERTY_MODE must be dry_run or live/.test(l)));

  // In dry run the client's own mailbox is not built, even with everything it would need set: the builder is never called.
  const mailEnv = { OWNER_MAIL_ADDRESS: "client@fixture-client.example.test", OWNER_GMAIL_OAUTH_CLIENT_ID: "fixture-id", OWNER_GMAIL_OAUTH_CLIENT_SECRET: "fixture-secret", OWNER_GMAIL_OAUTH_REFRESH_TOKEN: "fixture-token" };
  let built = 0;
  const builder = (env) => { built += 1; return ownerMailboxFromEnv(env); };
  assert.deepEqual(clientMailboxFromEnv(mailEnv, "dry_run", builder), { mailbox: null, why: "dry run: no mailbox is built" });
  assert.equal(built, 0);
  const live = clientMailboxFromEnv(mailEnv, "live", builder);
  assert.deepEqual([built, live.mailbox?.address, live.mailbox?.transport], [1, "client@fixture-client.example.test", "gmail_api"], "only an explicit live builds one (built here, never used)");
  // And a client's runner started in dry run with those variables set says so, and still builds nothing.
  const dry = await startRunner(envFor(CLIENT, await freePort(), { ...CLIENT_ENV, ...mailEnv }));
  assert.equal(dry.exit, null, dry.lines.join("\n"));
  assert.ok(dry.lines.some((l) => /^property: DRY RUN\..*No mailbox is built\.$/.test(l)));
  const mode = JSON.parse((await call(dry.base, CLIENT.token, "/v1/property/houses", { member: ids.client })).text);
  assert.deepEqual([mode.mode, mode.mailbox], ["dry_run", { connected: false, address: null }]);
});

test("item 7, create, run, delete: a made-up client is set up on a throwaway database, a draft is approved in dry run, the database is dropped, and the owner's rows are exactly as they were", async () => {
  const tables = (await rowsOf(OWNER, "select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' order by 1")).map((r) => r.name);
  assert.ok(tables.includes("properties") && tables.includes("approvals") && tables.length >= 37);
  const snapshot = async () => {
    const counts = {};
    for (const table of tables) counts[table] = (await rowsOf(OWNER, `select count(*)::int as n from ${table}`))[0].n;
    counts["(events, highest number)"] = (await rowsOf(OWNER, "select coalesce(max(seq), 0)::int as n from events"))[0].n;
    counts["(logins)"] = (await asAdmin("postgres", async (c) => (await c.query("select count(*)::int as n from pg_roles where rolname like $1", [`${OWNER.prefix}%`])).rows))[0].n;
    return counts;
  };
  const beforeCounts = await snapshot();

  // Create.
  const db = openClientDb("isothrowaway");
  await db.setup();
  const made = await db.newClient();
  // Run: import a list, draft an email to an agent, approve it in dry run.
  const s = await db.serve(made);
  const { on } = await db.withHouses(s);
  const draft = (await s.call("POST", `/v1/property/houses/${on[0].id}/messages`, { kind: "enquire", to: { email: "sales@fixture-agents.example.test" } })).body.message;
  const approved = await s.call("POST", `/v1/property/messages/${draft.id}/decision`, { decision: "send", payloadHash: draft.payloadHash });
  assert.deepEqual([approved.body.status, approved.body.reason], ["approved_not_sent", "dry_run"]);
  assert.equal((await db.rows("select count(*)::int as n from approvals where status = 'approved' and consumed_at is not null"))[0].n, 1);
  // Delete: the database and its three logins.
  await db.close();
  const left = await asAdmin("postgres", async (c) => ({
    databases: (await c.query("select count(*)::int as n from pg_database where datname = $1", [db.database])).rows[0].n,
    logins: (await c.query("select count(*)::int as n from pg_roles where rolname like $1", [`${db.prefix}%`])).rows[0].n,
  }));
  assert.deepEqual(left, { databases: 0, logins: 0 }, "nothing of the made-up client is left");

  assert.deepEqual(await snapshot(), beforeCounts, "not one row of the owner's changed");
  // The owner's runner is still up and still answers as it did.
  assert.equal((await call(owner.base, OWNER.token, `/v1/outputs/${ids.ownerOutput}`)).status, 200);
});

test("item 6, files (the runner's part): the client's image is built without the owner's folders and checks itself; the owner's image is as it was", async () => {
  const { ownerFoldersIn } = await import("../dist/profile.js");
  const root = path.resolve(RUNNER_DIR, "..");
  const there = ownerFoldersIn(root);
  assert.ok(there.includes("businesses") && there.includes("agents"), "in the repository the owner's folders are there");
  assert.deepEqual(ownerFoldersIn(EMPTY_ROOT), []);
  const client = readFileSync(path.join(root, "Dockerfile.client"), "utf8");
  const copies = client.split("\n").filter((l) => /^\s*COPY\b/.test(l));
  // Everything copied into the client's image: the runner's own code and the migrations. Nothing else.
  assert.deepEqual(copies.map((l) => l.trim().replace(/\s+/g, " ")), [
    "COPY runner/package.json runner/package-lock.json ./", "COPY runner/tsconfig.json ./", "COPY runner/src ./src",
    "COPY --from=build /white-house/runner/package.json ./runner/package.json", "COPY --from=build /white-house/runner/node_modules ./runner/node_modules", "COPY --from=build /white-house/runner/dist ./runner/dist",
    "COPY db/migrations /opt/white-house-db/migrations",
  ]);
  // It lists what is in it and stops the build if anything of the owner's is there.
  assert.match(client, /ls -A \/white-house/);
  assert.match(client, /for owned in businesses agents skills CLAUDE\.md/);
  assert.match(client, /CLIENT IMAGE CHECK FAILED[^\n]*exit 1/);
  // No route of the runner returns a file from disk: the only bytes that are not JSON are a letter's PDF, made from the database.
  const server = readFileSync(path.join(RUNNER_DIR, "src/server.ts"), "utf8");
  assert.ok(!/readFile|createReadStream|sendFile/.test(server));
  // The owner's image still has the floors' folders: its agents need them.
  assert.match(readFileSync(path.join(root, "Dockerfile"), "utf8"), /^COPY businesses \.\/businesses$/m);
});
