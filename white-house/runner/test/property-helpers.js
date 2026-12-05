// Harness for a CLIENT's tenant: its own throwaway database, set up by the same bootstrap the server runs, with the
// property-client profile. Every name, address and figure here is a TEST FIXTURE. No person or house here is real.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { adminUrl, control, makeClock, serverUrl } from "./helpers.js";
import { makeWhRoot } from "./house-helpers.js";
import { bootstrap } from "../dist/bootstrap.js";
import { createRuntime } from "../dist/runtime.js";
import { createRunnerServer } from "../dist/server.js";
import { seed } from "../dist/seed.js";

export const CLIENT_TOKEN = "fixture-client-token-not-a-secret";
export const PASSWORDS = { agent: "fixture-agent-password-1", gateway: "fixture-gateway-password-2", ui: "fixture-ui-password-3" };
export const FIXTURE_LIST = JSON.parse(readFileSync(new URL("./fixtures/property-list.json", import.meta.url), "utf8"));

const asAdmin = async (database, fn) => {
  const client = new pg.Client({ connectionString: adminUrl(database) });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
};

/**
 * One throwaway database for a test file, with its own three logins. `label` is lower case letters only.
 * Each `newClient()` is another made-up client in it, set up by the bootstrap with the property-client profile.
 */
export function openClientDb(label, { passwords = PASSWORDS } = {}) {
  if (!/^[a-z]{1,20}$/.test(label)) throw new Error("label must be lower case letters");
  const database = `wh_prop_${label}`;
  const prefix = `wh_prop${label}`;
  const loginUrl = (role, password = passwords[role], db = database) => {
    const url = new URL(serverUrl());
    url.username = `${prefix}_${role}`;
    url.password = password;
    url.pathname = `/${db}`;
    return url.toString();
  };
  const open = [];
  let pools = null;
  const drop = () => asAdmin("postgres", async (c) => {
    await c.query(`drop database if exists ${database} with (force)`);
    for (const role of ["agent", "gateway", "ui"]) await c.query(`drop role if exists ${prefix}_${role}`);
  });
  const db = {
    database, prefix, loginUrl, passwords,
    adminUrl: adminUrl(database),
    rows: (sql, params = []) => asAdmin(database, async (c) => (await c.query(sql, params)).rows),
    async setup() {
      await drop();
      await asAdmin("postgres", (c) => c.query(`create database ${database}`));
    },
    boot(over = {}) {
      return bootstrap({
        adminUrl: adminUrl(database), passwords, rolePrefix: prefix,
        tenantId: randomUUID(), tenantSlug: "fixture-client", tenantName: "Fixture Client Ltd",
        ownerName: "Fixture Operator", ownerEmail: "operator@fixture-operator.example.test",
        profile: "property-client", clientName: "Fixture Client", clientEmail: "client@fixture-client.example.test",
        ...over,
      });
    },
    /** Another made-up client: its tenant, its one floor and room, and its two members. */
    async newClient(over = {}) {
      const tenantId = randomUUID();
      const slug = `fixture-${tenantId.slice(0, 8)}`;
      // The first client in a file goes through the whole bootstrap (migrations, logins, seed), as a server's start does.
      // Later ones only need the seed, by the same code with the same profile: the database and its logins are already there.
      if (!pools) await db.boot({ tenantId, tenantSlug: slug, ...over });
      else {
        await seed({
          connectionString: adminUrl(database), tenantId, tenantSlug: slug, tenantName: "Fixture Client Ltd",
          ownerName: "Fixture Operator", ownerEmail: "operator@fixture-operator.example.test",
          profile: "property-client", clientName: "Fixture Client", clientEmail: "client@fixture-client.example.test", ...over,
        });
      }
      if (!pools) {
        pools = { gatewayDb: control.createDb(loginUrl("gateway")), uiDb: control.createDb(loginUrl("ui"), 4), agentDb: control.createDb(loginUrl("agent"), 4) };
        open.push({ close: () => Promise.all([pools.gatewayDb.end(), pools.uiDb.end(), pools.agentDb.end()]) });
      }
      const members = await db.rows("select member_id, role from members where tenant_id = $1", [tenantId]);
      const floor = (await db.rows("select business_id, slug from businesses where tenant_id = $1", [tenantId]))[0];
      return {
        tenantId, slug, businessId: floor.business_id, room: `${floor.slug}:property`,
        ownerId: members.find((m) => m.role === "owner").member_id,
        clientId: members.find((m) => m.role === "approver")?.member_id ?? null,
        ...pools,
      };
    },
    /** A runtime and a server for one client. The server needs a member on every call, as a client's does. */
    async serve(client, opts = {}) {
      const clock = opts.clock ?? makeClock(new Date("2026-12-02T10:00:00Z")); // a Wednesday
      const runtime = createRuntime({
        gatewayDb: client.gatewayDb, uiDb: client.uiDb, agentDb: client.agentDb, tenantId: client.tenantId,
        whRoot: opts.whRoot ?? makeWhRoot(), driver: null, apiKeyFor: () => undefined, now: clock.now, usdToGbp: 1,
        property: { mode: opts.mode ?? "dry_run", mailbox: opts.mailbox ?? null, post: opts.post ?? null, title: opts.title ?? null, notifier: opts.notifier ?? null, houseUrl: "https://house.example.test/house/property" },
        ...(opts.actionTypes ? { actionTypes: opts.actionTypes } : {}),
        ...(opts.connectors ? { connectors: opts.connectors } : {}),
      });
      const server = createRunnerServer({ runtime, token: opts.token ?? CLIENT_TOKEN, requireMember: opts.requireMember ?? true });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const base = `http://127.0.0.1:${server.address().port}`;
      const close = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
      open.push({ close });
      /** `as`: "client" (the default), "owner", or a member id; null sends no member at all. */
      const call = async (method, route, body, { as = "client", token = opts.token ?? CLIENT_TOKEN, raw = false } = {}) => {
        const member = as === "client" ? client.clientId : as === "owner" ? client.ownerId : as;
        const res = await fetch(`${base}${route}`, {
          method,
          headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(member ? { "x-wh-member": member } : {}), "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (raw) return { status: res.status, type: res.headers.get("content-type"), bytes: Buffer.from(await res.arrayBuffer()) };
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
      };
      return { runtime, clock, base, call, close, client };
    },
    /** Import the fixture list as the owner, and give back the houses as the API lists them. */
    async withHouses(s, list = FIXTURE_LIST) {
      const done = await s.call("POST", "/v1/property/import?version=fixture-v1", list, { as: "owner" });
      if (done.status !== 200) throw new Error(`fixture import failed: ${JSON.stringify(done.body)}`);
      const houses = (await s.call("GET", "/v1/property/houses")).body.houses;
      return { houses, on: houses.filter((x) => x.market === "on"), off: houses.filter((x) => x.market === "off") };
    },
    async close() {
      await Promise.all(open.map((x) => x.close()));
      await drop();
    },
  };
  return db;
}

/** A mailbox that records what it is asked to send. `fail` makes every method throw: for proving nothing touches it. */
export function stubMailbox({ address = "client@fixture-client.example.test", untouchable = false } = {}) {
  const sent = [];
  const touched = [];
  const touch = (what) => { touched.push(what); if (untouchable) throw new Error(`the mailbox was touched: ${what}`); };
  return {
    address, transport: "stub", sent, touched,
    async send(mail) { touch("send"); sent.push(mail); return { messageId: `<fixture-${sent.length}@fixture-client.example.test>` }; },
    async sentContains(messageId) { touch("sentContains"); return sent.length > 0 && typeof messageId === "string"; },
    async findReplies() { touch("findReplies"); return []; },
  };
}

const LEAD_STREETS = ["Lark", "Wren", "Heron", "Plover", "Curlew", "Dunlin", "Siskin"];
const LEAD_COUNCILS = ["Fixtureshire", "Fixture Vale", "Fixtureton"];

/**
 * One made-up lead, as the leads file gives it. `i` is its place in the list from 0: its rank is i + 1 and its
 * address is its own. Not for sale unless `market: "on"` is given. Nothing about it is real.
 */
export function fixtureLead(i, over = {}) {
  const market = over.market ?? "off";
  const pc = `ZZ${(i % 9) + 1} ${(i % 8) + 1}ZZ`;
  const num = String(i + 1);
  const base = {
    market, a: `${num} Fixture ${LEAD_STREETS[i % LEAD_STREETS.length]} Row, ${pc}`, pc, num, type: ["terraced", "semi-detached", "detached"][i % 3], fa: 70 + (i % 40),
    sell_rating: market === "on" ? 5 : 4 - (i % 4), sell_basis: "A fixture reason for the likely-to-sell rating.",
    profit_rating: 4 - (i % 4 === 3 ? 3 : i % 3), profit_basis: "A fixture reason for the profit rating.",
    next: market === "on" ? "Read the photos" : i % 5 === 4 ? "Hold" : "Send a letter", rank: i + 1,
  };
  const rest = market === "on"
    ? { price: 100000 + i * 1000, price_kind: "asking", url: `https://listings.example.test/fixture-${i + 1}`, lists: ["fixture-list"], days_on_market: 10 + i }
    : { council: LEAD_COUNCILS[i % LEAD_COUNCILS.length], band: "D", certificate_date: "2015-06-01", last_sale: null, signs: ["A fixture sign."], cautions: [], points: 30 };
  return { ...base, ...rest, ...over };
}

/** `n` made-up leads in rank order: every seventh is for sale, the rest are not. */
export const fixtureLeads = (n, from = 0) => Array.from({ length: n }, (_, k) => fixtureLead(from + k, (from + k) % 7 === 6 ? { market: "on" } : {}));
