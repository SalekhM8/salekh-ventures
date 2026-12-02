// Pre-flight: run this before a client is invited. It checks, against the real addresses, that the client's side
// and the owner's side are apart, that the client's runner is in dry run, and that a sign-up can see nothing.
// It prints a plain PASS / FAIL list and exits 1 if anything failed.
//
// SAFE AGAINST LIVE ADDRESSES. It reads, and it makes exactly one change: it creates one throwaway pending
// sign-up in the owner's house (an address at "preflight.invalid", which can receive nothing and is sent nothing)
// and revokes it again. It approves nothing, imports nothing, drafts nothing and sends nothing.
// IT NEVER PRINTS A TOKEN, A SECRET OR A SESSION: only what was asked and what came back.
//
// Run from the repository root, after `npm run test:house` (which compiles the site's own sign-in code this uses):
//
//   node e2e/preflight.mjs
//
// with these in the environment (set them in your shell for the one command; do not write them into a file):
//
//   PREFLIGHT_SITE_URL            the site, for example https://www.salekhventures.com
//   PREFLIGHT_OWNER_RUNNER_URL    the owner's runner
//   PREFLIGHT_CLIENT_RUNNER_URL   the client's runner
//   PREFLIGHT_OWNER_TOKEN         the owner's runner's WH_API_TOKEN
//   PREFLIGHT_CLIENT_TOKEN        the client's runner's WH_API_TOKEN
//   PREFLIGHT_SESSION_SECRET      the site's HOUSE_SESSION_SECRET (used here to make a real client session, as the site would)
//   PREFLIGHT_CLIENT_EMAIL        the client's sign-in address (must already be approved, or in HOUSE_MEMBERS)
//   PREFLIGHT_CLIENT_TENANT       the client's tenant slug
//   PREFLIGHT_CLIENT_MEMBER       the client's member id (from the client runner's start-up log)
//   PREFLIGHT_VARIABLE_NAMES      optional: a file holding the NAMES of the variables set on the client's service,
//                                 one per line (copy the names from the dashboard, never the values)
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const env = process.env;
const need = ["PREFLIGHT_SITE_URL", "PREFLIGHT_OWNER_RUNNER_URL", "PREFLIGHT_CLIENT_RUNNER_URL", "PREFLIGHT_OWNER_TOKEN", "PREFLIGHT_CLIENT_TOKEN", "PREFLIGHT_SESSION_SECRET", "PREFLIGHT_CLIENT_EMAIL", "PREFLIGHT_CLIENT_TENANT", "PREFLIGHT_CLIENT_MEMBER"];
const missing = need.filter((n) => !env[n]);
if (missing.length > 0) { console.error(`Not run. Not set: ${missing.join(", ")}`); process.exit(2); }
if (!existsSync(path.join(ROOT, ".house-test/houseAuth.js"))) { console.error("Not run. Run `npm run test:house` first: this uses the site's own sign-in code."); process.exit(2); }
const { makeSession } = createRequire(import.meta.url)(path.join(ROOT, ".house-test/houseAuth.js"));

const clean = (url) => url.trim().replace(/\/+$/, "");
const SITE = clean(env.PREFLIGHT_SITE_URL);
const OWNER = { url: clean(env.PREFLIGHT_OWNER_RUNNER_URL), token: env.PREFLIGHT_OWNER_TOKEN };
const CLIENT = { url: clean(env.PREFLIGHT_CLIENT_RUNNER_URL), token: env.PREFLIGHT_CLIENT_TOKEN, member: env.PREFLIGHT_CLIENT_MEMBER };
const SECRETS = [OWNER.token, CLIENT.token, env.PREFLIGHT_SESSION_SECRET];
const OWNER_WORDS = /roots|mastore|twilight|salekh-ventures/i;
const sessionEnv = { HOUSE_SESSION_SECRET: env.PREFLIGHT_SESSION_SECRET };
const clientSession = makeSession({ email: env.PREFLIGHT_CLIENT_EMAIL.trim().toLowerCase(), member: env.PREFLIGHT_CLIENT_MEMBER.toLowerCase(), tenant: env.PREFLIGHT_CLIENT_TENANT, role: "client" }, { env: sessionEnv });
if (!clientSession) { console.error("Not run. A client session could not be made: check the secret (32 characters or more), the address, the tenant slug and the member id."); process.exit(2); }
SECRETS.push(clientSession);

/** Nothing that is a secret is ever printed, whatever a server sent back. */
const scrub = (text) => SECRETS.reduce((t, s) => (s ? t.split(s).join("[hidden]") : t), String(text)).slice(0, 200);
const results = [];
const check = async (name, work) => {
  try {
    const why = await work();
    results.push({ ok: why === true, name, why: why === true ? "" : scrub(why) });
  } catch (err) {
    results.push({ ok: false, name, why: scrub(`could not be checked (${err instanceof Error ? err.name : "error"}${err?.cause?.code ? ` ${err.cause.code}` : ""})`) });
  }
  const r = results.at(-1);
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.ok ? "" : `\n      ${r.why}`}`);
};
const call = async (base, route, { token, member, cookie, method = "GET", body, origin } = {}) => {
  const res = await fetch(`${base}${route}`, {
    method, redirect: "manual", signal: AbortSignal.timeout(15_000),
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...(member ? { "x-wh-member": member } : {}), ...(cookie ? { cookie: `wh_session=${cookie}` } : {}),
      ...(method === "POST" ? { "content-type": "application/json", ...(origin ? { origin } : {}) } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json, location: res.headers.get("location") };
};
const expectStatus = (r, status, what) => (r.status === status ? true : `${what}: expected ${status}, got ${r.status}`);
const asClient = { token: CLIENT.token, member: CLIENT.member };

console.log("Pre-flight. One throwaway pending sign-up is made and revoked; nothing else is changed.\n");
console.log("The runners");
await check("the client's runner is up", async () => expectStatus(await call(CLIENT.url, "/health"), 200, "its health check"));
await check("the owner's runner is up", async () => expectStatus(await call(OWNER.url, "/health"), 200, "its health check"));
await check("the client's runner refuses the owner's token", async () => expectStatus(await call(CLIENT.url, "/v1/house", { token: OWNER.token, member: CLIENT.member }), 401, "the owner's token on the client's runner"));
await check("the owner's runner refuses the client's token", async () => expectStatus(await call(OWNER.url, "/v1/house", { token: CLIENT.token }), 401, "the client's token on the owner's runner"));
await check("the client's runner will not act for nobody: a call that names no member is refused", async () => expectStatus(await call(CLIENT.url, "/v1/house", { token: CLIENT.token }), 401, "the right token with no member"));
await check("the client's runner is a client's: one room, and it is a Property room", async () => {
  const r = await call(CLIENT.url, "/v1/house", asClient);
  if (r.status !== 200) return `asked as the client: got ${r.status} (is the member id right?)`;
  const rooms = (r.json?.rooms ?? []).map((x) => String(x.id));
  return rooms.length === 1 && rooms[0].endsWith(":property") ? true : `it has ${rooms.length} rooms, not one Property room`;
});
await check("DRY RUN is on: nothing can be sent or posted, and no mailbox is connected", async () => {
  const r = await call(CLIENT.url, "/v1/property/houses", asClient);
  if (r.status !== 200) return `the room could not be read: ${r.status}`;
  if (r.json?.mode !== "dry_run") return `the mode is "${r.json?.mode}", not dry_run`;
  return r.json?.mailbox?.connected === false && r.json?.post?.connected === false ? true : "a mailbox or a post provider is connected";
});
await check("nothing is set to go without asking, and nothing is stopped", async () => {
  const r = await call(CLIENT.url, "/v1/property/settings", asClient);
  if (r.status !== 200) return `the settings could not be read: ${r.status}`;
  const on = Object.entries(r.json?.settings?.auto ?? {}).filter(([, v]) => v?.on).map(([k]) => k);
  if (on.length > 0) return `set to go without asking: ${on.join(", ")}`;
  return r.json?.stopped === false ? true : "everything is stopped (the kill switch is set)";
});
await check("isolation 3: the client's runner has nothing of the owner's (rooms, sign-ups, floors)", async () => {
  for (const route of ["/v1/rooms/roots:data/approvals", "/v1/rooms/salekh-ventures:outreach/followups", "/v1/rooms/mastore:research/approvals", "/v1/accounts"]) {
    const r = await call(CLIENT.url, route, asClient);
    if (r.status !== 404) return `${route} answered ${r.status}, not 404`;
  }
  const house = await call(CLIENT.url, "/v1/house", asClient);
  return OWNER_WORDS.test(house.text) ? "the client's house names one of the owner's floors" : true;
});
await check("owner-only variables: the client's runner started as a client's service, which refuses to start with any of them set", async () => {
  // A client's service checks its own variables before it starts and stops if it finds one of the owner's. That it
  // is up, as a client's (above), is that check having passed. With a list of names, they are checked here as well.
  const r = await call(CLIENT.url, "/v1/accounts", asClient);
  if (r.status !== 404) return "it does not behave as a client's service";
  const file = env.PREFLIGHT_VARIABLE_NAMES;
  if (!file) return true;
  const { OWNER_ONLY_ENV } = await import(path.join(ROOT, "white-house/runner/dist/profile.js"));
  const names = readFileSync(file, "utf8").split(/\r?\n/).map((l) => l.split("=")[0].trim()).filter(Boolean);
  const bad = names.filter((n) => OWNER_ONLY_ENV.includes(n) || n.startsWith("ANTHROPIC_API_KEY"));
  return bad.length === 0 ? true : `set on the client's service and must not be: ${bad.join(", ")}`;
});

console.log("\nThe site, as the client (a real session, made as the site makes one)");
const site = (route, opts = {}) => call(SITE, route, opts);
await check("the client's session opens the client's room", async () => {
  const r = await site("/api/house/v1/property/houses", { cookie: clientSession });
  if (r.status === 401) return "the session was refused: is the client approved (or in HOUSE_MEMBERS) for this tenant, as this member, and is the secret the site's?";
  return r.status === 200 && r.json?.mode === "dry_run" ? true : `got ${r.status}${r.json?.mode ? `, mode ${r.json.mode}` : ""}`;
});
await check("isolation 2: with the client's session every one of the owner's paths is not found, and no answer names anything of the owner's", async () => {
  const gets = ["v1/house", "v1/accounts", "v1/instructions", "v1/rooms/roots:data/approvals", "v1/rooms/salekh-ventures:outreach/followups", "v1/rooms/salekh-ventures:outreach/calls", "v1/property/decisions"];
  for (const route of gets) {
    const r = await site(`/api/house/${route}`, { cookie: clientSession });
    if (r.status !== 404) return `${route} answered ${r.status}, not 404`;
    if (OWNER_WORDS.test(r.text)) return `${route} named one of the owner's floors`;
  }
  // Asked with a body that would change nothing even if it were let through (it is not: each is 404 before any runner is asked).
  for (const route of ["v1/ask", "v1/property/letter-wording", "v1/property/import"]) {
    const r = await site(`/api/house/${route}`, { cookie: clientSession, method: "POST", body: {}, origin: SITE });
    if (r.status !== 404) return `POST ${route} answered ${r.status}, not 404`;
  }
  return true;
});
await check("a session that has been tampered with, and no session at all, are refused", async () => {
  const forged = clientSession.replace(/\.[^.]+$/, `.${"A".repeat(43)}`);
  const a = await site("/api/house/v1/property/houses", { cookie: forged });
  const b = await site("/api/house/v1/property/houses");
  return a.status === 401 && b.status === 401 ? true : `tampered: ${a.status}, none: ${b.status} (both should be 401)`;
});
await check("the client never loads the owner's house or the owner's sign-ups page", async () => {
  const house = await site("/house", { cookie: clientSession });
  const accounts = await site("/house/accounts", { cookie: clientSession });
  const to = (r) => (r.location ? new URL(r.location, SITE).pathname : `(${r.status})`);
  return to(house) === "/house/property" && to(accounts) === "/house/property" ? true : `/house went to ${to(house)}, /house/accounts went to ${to(accounts)}`;
});

console.log("\nA sign-up (one throwaway account, made and revoked)");
const throwaway = `preflight-${randomBytes(6).toString("hex")}@preflight.invalid`;
let made = false;
await check("a new sign-up becomes a pending account", async () => {
  const r = await call(OWNER.url, "/v1/accounts/signup", { token: OWNER.token, method: "POST", body: { email: throwaway, name: "Pre-flight check" } });
  if (r.status !== 200 || r.json?.status !== "pending") return `signing up answered ${r.status} ${r.json?.status ?? ""}`;
  const looked = await call(OWNER.url, "/v1/accounts/lookup", { token: OWNER.token, method: "POST", body: { email: throwaway } });
  made = looked.json?.status === "pending";
  return made ? true : "no account was made (the day's limit on new accounts may have been reached: try again tomorrow)";
});
await check("a pending account reaches nothing: every path is not found", async () => {
  const pending = makeSession({ email: throwaway, member: null, tenant: "pending", role: "pending" }, { env: sessionEnv });
  SECRETS.push(pending);
  for (const route of ["v1/property/houses", "v1/house", "v1/accounts", "v1/property/summaries"]) {
    const r = await site(`/api/house/${route}`, { cookie: pending });
    if (r.status !== 404) return `${route} answered ${r.status}, not 404`;
  }
  const page = await site("/house/property", { cookie: pending });
  return page.location && new URL(page.location, SITE).pathname === "/house/pending" ? true : "the room did not send a pending account to the holding page";
});
await check("the throwaway account was revoked again, and a revoke is seen at once", async () => {
  if (!made) return "there was no account to revoke";
  const list = await call(OWNER.url, "/v1/accounts", { token: OWNER.token });
  const mine = (list.json?.accounts ?? []).find((a) => a.email === throwaway);
  if (!mine) return "the throwaway account was not in the list";
  const revoked = await call(OWNER.url, `/v1/accounts/${mine.id}/revoke`, { token: OWNER.token, method: "POST", body: {} });
  const looked = await call(OWNER.url, "/v1/accounts/lookup", { token: OWNER.token, method: "POST", body: { email: throwaway } });
  return revoked.status === 200 && looked.json?.status === "revoked" ? true : `revoke answered ${revoked.status}; the account is now "${looked.json?.status}". REVOKE IT BY HAND at /house/accounts: ${throwaway}`;
});

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed.${failed === 0 ? " Ready to invite the client." : " Do not invite the client until every line passes."}`);
process.exit(failed === 0 ? 0 : 1);
