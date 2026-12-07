import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ControlError } from "./control/errors.js";
import type { Runtime } from "./runtime.js";


export interface ServerOptions {
  /** With no runtime the server answers the health check and nothing else. */
  runtime?: Runtime;
  /** WH_API_TOKEN. The API routes do not start without it. */
  token?: string;
  /**
   * true when the server sits behind a proxy that sets X-Forwarded-For (Railway does): the caller's address is
   * then the first one in that header. false: the address of the connection itself.
   */
  trustProxy?: boolean;
  /**
   * WH_REQUIRE_MEMBER=1. true: every /v1 call must also say who is signed in, in the `x-wh-member` header, and that
   * must be an active member of this runner's tenant; everything the call does is then recorded in that member's
   * name. false (the default): the header is ignored and the API acts as the tenant's first owner, as before.
   */
  requireMember?: boolean;
  now?: () => number;
}

/** After this many wrong or missing tokens from one address inside the window, that address is told to wait. */
const MAX_FAILED_AUTH = 10;
const FAILED_AUTH_WINDOW_MS = 5 * 60_000;
const MAX_TRACKED_ADDRESSES = 5000;

const MAX_BODY_BYTES = 64 * 1024;
/** The list of houses is one file, sent whole. This limit is for that one route and no other. */
const MAX_IMPORT_BYTES = 1024 * 1024;
/** One call of the leads import: up to 2,000 leads. */
const MAX_LEADS_IMPORT_BYTES = 4 * 1024 * 1024;

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
}

/** Constant time: both sides are hashed to the same length first, so neither the token nor its length shows in the timing. */
function tokenMatches(header: string | undefined, token: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(digest(header.slice(7)), digest(token));
}

/**
 * The runner's HTTP server: the health check, and the API in runner/API.md
 * when it is given a runtime and a token. The browser never calls this: the
 * site's server does, with the token.
 */
export function createRunnerServer(options: ServerOptions = {}): Server {
  const { runtime } = options;
  const token = options.token ?? "";
  if (runtime && !token) {
    throw new Error("WH_API_TOKEN is not set. The API routes are not started without it.");
  }

  async function api(req: IncomingMessage, res: ServerResponse, method: string, parts: string[], rt: Runtime, query: URLSearchParams): Promise<void> {
    const isImport = method === "POST" && parts.length === 2 && parts[0] === "property" && parts[1] === "import";
    // Leads come 2,000 to a call: more than the short list's whole file.
    const isLeads = method === "POST" && parts.length === 3 && parts[0] === "property" && parts[1] === "leads" && parts[2] === "import";
    const body = method === "POST" ? await readJson(req, isLeads ? MAX_LEADS_IMPORT_BYTES : isImport ? MAX_IMPORT_BYTES : MAX_BODY_BYTES).catch(() => undefined) : {};
    if (body === undefined) return send(res, 400, { reason: "invalid_json" });
    const [a, b, c] = parts.map((p) => decodeURIComponent(p));
    const route = `${method} ${a}${parts.length > 1 ? "/:id" : ""}${c ? `/${c}` : ""}`;
    const fail = (r: { status: number; reason?: string }) => send(res, r.status, r.status === 404 ? { error: "not_found" } : { reason: r.reason });
    if (a === "property") return propertyApi(res, method, parts.slice(1).map((p) => decodeURIComponent(p)), rt, query, body, fail);

    switch (parts.length <= 3 ? route : "") {
      case "GET house":
        return send(res, 200, await rt.house());
      case "GET outputs/:id": {
        const r = await rt.getOutput(b as string);
        return r.status === 200 ? send(res, 200, r.output) : fail(r);
      }
      case "POST outputs/:id/score": {
        const r = await rt.scoreOutput(b as string, body);
        return r.status === 200 ? send(res, 200, { ok: true }) : fail(r);
      }
      case "GET rooms/:id/enquiries": {
        const r = await rt.listSent(b as string, query.get("since"));
        return r.status === 200 ? send(res, 200, { enquiries: r.enquiries }) : fail(r);
      }
      case "GET rooms/:id/replies": {
        const r = await rt.listReplies(b as string, query.get("since"));
        return r.status === 200 ? send(res, 200, { replies: r.replies }) : fail(r);
      }
      case "GET rooms/:id/approvals": {
        const r = await rt.listApprovals(b as string);
        return r.status === 200 ? send(res, 200, { approvals: r.approvals }) : fail(r);
      }
      case "GET rooms/:id/calls": {
        const r = await rt.listCalls(b as string);
        return r.status === 200 ? send(res, 200, { calls: r.calls }) : fail(r);
      }
      case "POST prospects/:id/outcome": {
        const r = await rt.recordCallOutcome(b as string, body);
        return r.status === 200 ? send(res, 200, { ok: true }) : fail(r);
      }
      case "POST prospects/:id/put-back": {
        const r = await rt.putBack(b as string, body);
        return r.status === 200 ? send(res, 200, { ok: true, lifted: r.lifted }) : fail(r);
      }
      case "GET rooms/:id/followups": {
        const r = await rt.listFollowups(b as string);
        return r.status === 200 ? send(res, 200, { followups: r.followups, rung: r.rung, ownerMailbox: r.ownerMailbox, drafting: r.drafting }) : fail(r);
      }
      case "POST rooms/:id/followup-rung": {
        const r = await rt.setFollowupRung(b as string, body);
        return r.status === 200 ? send(res, 200, { rung: r.rung }) : fail(r);
      }
      case "POST prospects/:id/followup": {
        const r = await rt.requestFollowup(b as string, body);
        return r.status === 200 ? send(res, 202, { ok: true }) : fail(r);
      }
      case "GET rooms/:id/plans": {
        const r = await rt.listPlans(b as string);
        return r.status === 200 ? send(res, 200, { plans: r.plans, making: r.making }) : fail(r);
      }
      case "POST prospects/:id/plan": {
        const r = await rt.requestPlan(b as string);
        return r.status === 200 ? send(res, 202, { ok: true }) : fail(r);
      }
      case "POST followups/:id": {
        const r = await rt.editFollowup(b as string, body);
        return r.status === 200 ? send(res, 200, { followup: r.followup }) : fail(r);
      }
      case "POST followups/:id/decision": {
        const r = await rt.decideFollowup(b as string, body);
        return r.status === 200 ? send(res, 200, r.result) : fail(r);
      }
      case "POST approvals/:id": {
        // "batch" is not an id: several decisions in one request, each through the single path.
        if (b === "batch") {
          const r = await rt.decideBatch(body);
          return r.status === 200 ? send(res, 200, { results: r.results }) : fail(r);
        }
        const r = await rt.answerApproval(b as string, body);
        return r.status === 200 ? send(res, 200, r.result) : fail(r);
      }
      // Self-serve sign-up (the owner's house only). Personal data on purpose: never cached, never logged.
      case "GET accounts": {
        const r = await rt.accounts.list();
        return r.status === 200 ? send(res, 200, { accounts: r.accounts }) : fail(r);
      }
      case "POST accounts/:id": {
        const r = b === "signup" ? await rt.accounts.signup(body) : b === "lookup" ? await rt.accounts.lookup(body) : b === "verified" ? await rt.accounts.verified(body) : { status: 404 as const };
        return r.status === 200 ? send(res, 200, "result" in r ? r.result : { ok: true }) : fail(r);
      }
      case "POST accounts/:id/approve": {
        const r = await rt.accounts.approve(b as string, body);
        return r.status === 200 ? send(res, 200, { account: r.account }) : fail(r);
      }
      case "POST accounts/:id/revoke": {
        const r = await rt.accounts.revoke(b as string);
        return r.status === 200 ? send(res, 200, { account: r.account }) : fail(r);
      }
      case "POST kill-switch": {
        const r = await rt.setKillSwitch(body);
        return r.status === 200 ? send(res, 200, { killSwitch: r.killSwitch }) : fail(r);
      }
      case "POST rooms/:id/run": {
        const r = await rt.startRun(b as string, body);
        return r.status === 202 ? send(res, 202, { runId: r.runId }) : fail(r);
      }
      case "POST rooms/:id/acknowledge": {
        const r = await rt.acknowledge(b as string);
        return r.status === 200 ? send(res, 200, { ok: true }) : fail(r);
      }
      case "POST ask": {
        const r = await rt.ask(body);
        return r.status === 202 ? send(res, 202, { id: r.id }) : fail(r);
      }
      case "GET instructions": {
        const r = await rt.listInstructions();
        return r.status === 200 ? send(res, 200, { instructions: r.instructions }) : fail(r);
      }
      case "POST instructions/:id": {
        const r = await rt.decideInstruction(b as string, body);
        return r.status === 200 ? send(res, 200, { instruction: r.instruction }) : fail(r);
      }
      default:
        return send(res, 404, { error: "not_found" });
    }
  }

  /**
   * The Property room (a client's houses). On a tenant with no Property floor every one of these answers 404.
   * The routes that carry an email, a letter or a house's detail return personal data on purpose: never cached, never logged.
   */
  async function propertyApi(res: ServerResponse, method: string, parts: string[], rt: Runtime, query: URLSearchParams, body: unknown, fail: (r: { status: number; reason?: string }) => void): Promise<void> {
    const p = rt.property;
    const [a, id, c] = parts;
    const key = `${method} ${a ?? ""}${parts.length > 1 ? "/:id" : ""}${c ? `/${c}` : ""}`;
    const answer = <T extends { status: number; reason?: string }>(r: T, pick: (ok: T & { status: 200 }) => unknown) => (r.status === 200 ? send(res, 200, pick(r as T & { status: 200 })) : fail(r));
    switch (parts.length <= 3 ? key : "") {
      case "POST import":
        return answer(await p.importList(body, query.get("version")), (r) => ({ imported: (r as any).imported }));
      case "GET houses":
        return answer(await p.houses(), ({ status: _s, ...rest }) => rest);
      case "GET leads":
        return answer(await p.listLeads(Object.fromEntries(query)), ({ status: _s, ...rest }) => rest);
      case "GET leads/:id":
        if (id !== "counts") return send(res, 404, { error: "not_found" });
        return answer(await p.countLeads(), (r) => ({ counts: (r as any).counts }));
      case "POST leads/:id":
        if (id !== "import") return send(res, 404, { error: "not_found" });
        return answer(await p.importLeads(body), (r) => ({ imported: (r as any).imported }));
      case "GET inbox":
        return answer(await p.inbox(), ({ status: _s, ...rest }) => rest);
      case "POST area":
        return answer(await p.setArea(body), (r) => ({ ok: true, area: (r as any).area }));
      case "POST houses/:id/replies":
        return answer(await p.recordReply(id as string, body), (r) => ({ reply: (r as any).reply }));
      case "POST houses/:id/dealt-with":
        return answer(await p.dealtWith(id as string, body), (r) => ({ ok: true, replies: (r as any).replies }));
      case "GET desk":
        return answer(await p.desk(), ({ status: _s, ...rest }) => rest);
      case "POST houses/:id/grade":
        return answer(await p.saveGrade(id as string, body), (r) => ({ grade: (r as any).grade }));
      case "POST houses/:id/checks":
        return answer(await p.saveChecks(id as string, body), (r) => ({ checks: (r as any).checks }));
      // The read-back of every quick check, grade and note (npm run export-checks). Never through the site.
      case "GET checks":
        return answer(await p.exportChecks(), (r) => ({ houses: (r as any).houses }));
      case "POST houses/:id/note":
        return answer(await p.saveNote(id as string, body), (r) => ({ note: (r as any).note }));
      case "POST replies/:id":
        return answer(await p.correctReply(id as string, body), (r) => ({ reply: (r as any).reply }));
      case "POST replies/:id/remove":
        return answer(await p.removeReply(id as string, body), () => ({ ok: true }));
      case "GET pipeline":
        return answer(await p.pipeline(), ({ status: _s, ...rest }) => rest);
      case "GET letter-batches":
        return answer(await p.listBatches(), (r) => ({ batches: (r as any).batches }));
      case "POST letter-batches":
        return answer(await p.prepareBatch(body), (r) => ({ batch: (r as any).batch }));
      case "GET letter-batches/:id":
        return answer(await p.viewBatch(id as string), (r) => ({ batch: (r as any).batch }));
      case "POST letter-batches/:id/decision":
        return answer(await p.decideBatch(id as string, body), (r) => ({ result: (r as any).result, batch: (r as any).batch }));
      case "GET houses/:id":
        return answer(await p.house(id as string), ({ status: _s, ...rest }) => rest);
      case "POST houses/:id/decision":
        return answer(await p.decide(id as string, body), (r) => ({ decision: (r as any).decision }));
      case "POST houses/:id/agent":
        return answer(await p.setAgent(id as string, body), (r) => ({ house: (r as any).house }));
      case "POST houses/:id/messages":
        return answer(await p.createMessage(id as string, body), (r) => ({ message: (r as any).message, held: (r as any).held }));
      case "POST houses/:id/letters":
        return answer(await p.createLetter(id as string, body), (r) => ({ letter: (r as any).letter, held: (r as any).held }));
      case "POST houses/:id/viewings":
        return answer(await p.recordViewing(id as string, body), (r) => ({ viewing: (r as any).viewing }));
      case "POST viewings/:id":
        return answer(await p.setViewingStatus(id as string, body), (r) => ({ viewing: (r as any).viewing }));
      case "GET decisions":
        return answer(await p.decisions(), (r) => ({ decisions: (r as any).decisions }));
      case "POST messages/:id":
        return answer(await p.editMessage(id as string, body), (r) => ({ message: (r as any).message, held: (r as any).held }));
      case "POST messages/:id/decision":
        return answer(await p.decideMessage(id as string, body), (r) => (r as any).result);
      case "POST letters/:id":
        return answer(await p.editLetter(id as string, body), (r) => ({ letter: (r as any).letter, held: (r as any).held }));
      case "POST letters/:id/decision":
        return answer(await p.decideLetter(id as string, body), (r) => (r as any).result);
      case "GET letters/:id/pdf": {
        const r = await p.letterPdf(id as string);
        if (r.status !== 200) return fail(r);
        res.writeHead(200, { "content-type": "application/pdf", "cache-control": "no-store", "content-length": String(r.pdf.length) });
        res.end(r.pdf);
        return;
      }
      case "GET suppressions":
        return answer(await p.suppressions(), (r) => ({ suppressions: (r as any).suppressions }));
      case "POST suppressions":
        return answer(await p.suppress(body), (r) => ({ ok: true, added: (r as any).added }));
      case "POST letter-wording":
        return answer(await p.setWording(body), (r) => ({ ok: true, supplied: (r as any).supplied }));
      case "GET templates":
        return answer(await p.listTemplates(), (r) => ({ templates: (r as any).templates }));
      case "GET templates/:id":
        return answer(await p.getTemplate(id as string), (r) => ({ template: (r as any).template, history: (r as any).history }));
      case "POST templates/:id":
        return answer(await p.saveTemplate(id as string, body), (r) => ({ template: (r as any).template }));
      case "POST templates/:id/reset":
        return answer(await p.resetTemplate(id as string), (r) => ({ template: (r as any).template }));
      case "POST templates/:id/preview":
        return answer(await p.previewTemplate(id as string, body), (r) => ({ preview: (r as any).preview, problems: (r as any).problems, note: (r as any).note }));
      case "GET summaries":
        return answer(await p.summaries(), (r) => ({ summaries: (r as any).summaries }));
      case "POST templates/:id/confirm":
        return answer(await p.confirmTemplate(id as string), (r) => ({ template: (r as any).template }));
      case "GET settings":
        return answer(await p.settings(), ({ status: _s, ...rest }) => rest);
      case "POST settings":
        return answer(await p.saveSettings(body), ({ status: _s, ...rest }) => rest);
      default:
        return send(res, 404, { error: "not_found" });
    }
  }

  const clock = options.now ?? Date.now;
  const failures = new Map<string, { count: number; since: number }>();
  const addressOf = (req: IncomingMessage): string => {
    const forwarded = options.trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim() : "";
    return (forwarded || req.socket.remoteAddress || "unknown").slice(0, 64);
  };
  /** Count one wrong token. Returns true once this address has had too many. */
  const tooMany = (address: string, failed: boolean): boolean => {
    const now = clock();
    let entry = failures.get(address);
    if (entry && now - entry.since > FAILED_AUTH_WINDOW_MS) { failures.delete(address); entry = undefined; }
    if (!failed) return (entry?.count ?? 0) >= MAX_FAILED_AUTH;
    if (!entry) {
      // Bounded: a flood of addresses cannot grow this without end. The oldest entry goes first.
      if (failures.size >= MAX_TRACKED_ADDRESSES) failures.delete(failures.keys().next().value as string);
      entry = { count: 0, since: now };
      failures.set(address, entry);
    }
    entry.count += 1;
    return entry.count > MAX_FAILED_AUTH;
  };

  return createServer((req, res) => {
    let pathname: string;
    let query: URLSearchParams;
    try {
      const url = new URL(req.url ?? "/", "http://runner");
      pathname = url.pathname;
      query = url.searchParams;
    } catch {
      return send(res, 404, { error: "not_found" });
    }
    const method = req.method ?? "GET";
    // The one route with no token. It says the process is up and nothing else: no version, no uptime, no state.
    if (method === "GET" && pathname === "/health") return send(res, 200, { status: "ok" });
    const parts = pathname.split("/").filter(Boolean);
    if (!runtime || parts[0] !== "v1") return send(res, 404, { error: "not_found" });
    // Every route under /v1 needs the token. It is checked here, before any route is looked at.
    const address = addressOf(req);
    if (!tokenMatches(req.headers.authorization, token)) {
      if (tooMany(address, true)) {
        res.setHeader("retry-after", String(Math.ceil(FAILED_AUTH_WINDOW_MS / 1000)));
        return send(res, 429, { error: "too_many_attempts" });
      }
      return send(res, 401, { error: "unauthorised" });
    }
    const routeName = `${method} /v1/${parts[1] ?? ""}`.slice(0, 40).replace(/[^A-Za-z0-9/ _-]/g, "");
    const failed = (err: unknown) => {
      // Something only an owner may do, asked for by a member who is not one: said plainly, and not a fault.
      if (err instanceof ControlError && err.code === "not_permitted") {
        if (!res.headersSent) send(res, 403, { reason: "not_permitted" });
        return;
      }
      // Nothing the caller sent is written to the log: not the path beyond its first word, not the body, not an error's own text.
      console.error(`${routeName} failed: ${err instanceof Error ? err.name : "error"}`);
      if (!res.headersSent) send(res, 500, { error: "internal_error" });
    };
    const run = () => api(req, res, method, parts.slice(1), runtime, query);
    if (!options.requireMember) {
      run().catch(failed);
      return;
    }
    // Who is signed in: an active member of THIS tenant, or the call goes no further. Another tenant's member is nobody here.
    const header = req.headers["x-wh-member"];
    runtime.memberOf(typeof header === "string" ? header : null).then((member) => {
      if (!member) return send(res, 401, { error: "unauthorised" });
      return runtime.actingAs(member.memberId, run);
    }).catch(failed);
  });
}
