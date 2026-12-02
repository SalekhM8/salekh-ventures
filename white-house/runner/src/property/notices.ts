import { lock, type Tx } from "../control/db.js";
import { tenantDay } from "../control/runs.js";
import { type PropertyDeps } from "./common.js";
import { readSettings, type Settings } from "./settings.js";

/**
 * Emails that tell the client something has happened in their room, sent to the address they sign in with.
 *
 *   - four kinds, each with its own switch in the client's settings: new houses were added; something has waited
 *     for a yes; what was sent without asking (once a day); the Friday summary is ready
 *   - A COUNT AND A LINK, NEVER A DETAIL: no address of a house, no name, no price, no wording of any message.
 *     The texts below are fixed, and the only things put into them are whole numbers and the room's own address
 *   - each one goes at most once: a row in `property_notices` under a key (an import, an approval, a day, a summary)
 *   - a send that fails is written down as failed and is not tried again: a notice is never worth sending twice
 *   - with no sender set up, nothing is sent and that is written down too
 *
 * The sender is behind an interface. The real one posts to the mail service the site already uses for sign-in
 * links; tests use the stub, and nothing in a test reaches a mail service.
 */

export interface Notice { to: string; subject: string; text: string }
export interface Notifier {
  send(notice: Notice): Promise<void>;
}

/** A sender for tests: it keeps what it is handed and sends nothing. */
export function createStubNotifier(options: { failWith?: string } = {}): Notifier & { sent: Notice[] } {
  const sent: Notice[] = [];
  return {
    sent,
    async send(notice) {
      if (options.failWith) throw new Error(options.failWith);
      sent.push(notice);
    },
  };
}

/**
 * The real sender: one POST to the transactional mail service (Resend), the same service the site sends sign-in
 * links through. `fetchImpl` is given in tests, so that no test makes a request.
 */
export function createResendNotifier(options: { apiKey: string; from: string; fetchImpl?: typeof fetch }): Notifier {
  const call = options.fetchImpl ?? fetch;
  return {
    async send(notice) {
      const res = await call("https://api.resend.com/emails", {
        method: "POST", signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ from: options.from, to: [notice.to], subject: notice.subject, text: notice.text }),
      });
      // The status and nothing else: an error body could repeat the address.
      if (!res.ok) throw new Error(`the mail service answered ${res.status}`);
    },
  };
}

/** The sender from the runner's own settings, or why there is none. Reads names only; logs nothing. */
export function notifierFromEnv(env: NodeJS.ProcessEnv): { notifier: Notifier | null; why: string } {
  const apiKey = env.NOTIFY_RESEND_API_KEY?.trim();
  const from = env.NOTIFY_FROM_EMAIL?.trim();
  if (!apiKey || !from) return { notifier: null, why: "NOTIFY_RESEND_API_KEY and NOTIFY_FROM_EMAIL are not both set" };
  return { notifier: createResendNotifier({ apiKey, from }), why: "" };
}

/**
 * Where the client's room is on the site: WH_HOUSE_URL, or the default. It must be a plain https address (http on
 * this machine, for a local run). null: it is set and is not one.
 */
export function houseUrlFromEnv(env: NodeJS.ProcessEnv, fallback: string): string | null {
  const given = env.WH_HOUSE_URL?.trim();
  if (!given) return fallback;
  try {
    const url = new URL(given);
    const local = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
    if ((url.protocol !== "https:" && !local) || url.search || url.hash || url.username || url.password) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

export type NoticeKind = "new_houses" | "waiting" | "auto_rollup" | "weekly";
const SWITCH: Record<NoticeKind, keyof Settings["notify"]> = { new_houses: "newHouses", waiting: "waiting", auto_rollup: "autoSends", weekly: "weekly" };

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The fixed texts. Whole numbers and the room's own address are the only things ever put into them. */
export function noticeText(kind: NoticeKind, counts: { n: number; hours?: number; letters?: number }, houseUrl: string): { subject: string; text: string } {
  const foot = `\n\nTo stop these emails, open Settings in your room: ${houseUrl}/settings`;
  if (kind === "new_houses") {
    return { subject: "New houses in your room", text: `${plural(counts.n, "new house has", "new houses have")} been added to your room.\n\nSee them: ${houseUrl}${foot}` };
  }
  if (kind === "waiting") {
    return {
      subject: counts.n === 1 ? "Something is waiting for your yes" : `${counts.n} things are waiting for your yes`,
      text: `${plural(counts.n, "email or letter has", "emails or letters have")} waited more than ${plural(counts.hours ?? 0, "hour", "hours")} for your yes. Nothing goes until you say so.\n\nRead and decide: ${houseUrl}${foot}`,
    };
  }
  if (kind === "auto_rollup") {
    const parts = [counts.n > 0 ? plural(counts.n, "email to an estate agent", "emails to estate agents") : "", (counts.letters ?? 0) > 0 ? plural(counts.letters ?? 0, "letter", "letters") : ""].filter(Boolean).join(" and ");
    return { subject: "What was sent without asking yesterday", text: `Yesterday, ${parts} went without asking, as you set.\n\nSee what went: ${houseUrl}${foot}` };
  }
  return { subject: "Your weekly summary is ready", text: `Your weekly summary is ready.\n\nRead it: ${houseUrl}/summary${foot}` };
}

export function createNotices(deps: Pick<PropertyDeps, "db" | "tenantId" | "clock" | "notifier" | "houseUrl">) {
  const { db, tenantId } = deps;
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.tx(tenantId, fn);

  /**
   * Send one notice for one or more keys, each of which has not had one. Every key is written down with what
   * happened. Returns what happened, or null when there was nothing new to tell.
   */
  async function tell(businessId: string, kind: NoticeKind, keys: string[], counts: (fresh: number) => { n: number; hours?: number; letters?: number }): Promise<string | null> {
    if (keys.length === 0) return null;
    return tx(async (t) => {
      // One at a time for a kind, so that two ticks cannot both send.
      await lock(t, "property-notice", businessId, kind);
      const had = new Set((await t.query("select notice_key from property_notices where business_id = $1 and kind = $2 and notice_key = any ($3::text[])", [businessId, kind, keys])).rows.map((r) => r.notice_key as string));
      const fresh = keys.filter((k) => !had.has(k));
      if (fresh.length === 0) return null;
      const settings = (await readSettings(t, businessId)).settings;
      const to = (await t.query("select email from members where may_approve and status = 'active' and email is not null order by created_at, member_id limit 1")).rows[0]?.email as string | undefined;
      let outcome: "sent" | "switched_off" | "no_sender" | "failed";
      if (settings.notify[SWITCH[kind]] !== true) outcome = "switched_off";
      else if (!deps.notifier || !to) outcome = "no_sender";
      else {
        try {
          await deps.notifier.send({ to, ...noticeText(kind, counts(fresh.length), deps.houseUrl) });
          outcome = "sent";
        } catch {
          outcome = "failed";
        }
      }
      for (const key of fresh) {
        await t.query("insert into property_notices (tenant_id, business_id, kind, notice_key, outcome, created_at) values ($1, $2, $3, $4, $5, $6)", [tenantId, businessId, kind, key, outcome, deps.clock()]);
      }
      return outcome;
    });
  }

  /** New houses were added by an import: one email per import, with how many. */
  const newHouses = (businessId: string, added: number, importKey: string) => (added > 0 ? tell(businessId, "new_houses", [importKey], () => ({ n: added })) : Promise.resolve(null));

  /** The weekly summary was written. */
  const weekly = (businessId: string, outputId: string) => tell(businessId, "weekly", [`output:${outputId}`], () => ({ n: 1 }));

  /** On the minute: anything that has waited too long for a yes, and yesterday's automatic sends. */
  async function tick(businessId: string): Promise<void> {
    const now = deps.clock();
    const found = await tx(async (t) => {
      const settings = (await readSettings(t, businessId)).settings;
      const before = new Date(now.getTime() - settings.notify.waitingHours * 60 * 60 * 1000);
      const waiting = (await t.query(
        `select approval_id from property_messages where business_id = $1 and status = 'waiting' and approval_id is not null and updated_at <= $2
         union all
         select approval_id from property_letters where business_id = $1 and status = 'waiting' and approval_id is not null and updated_at <= $2`, [businessId, before])).rows.map((r) => `approval:${r.approval_id as string}`);
      const today = await tenantDay(t, now);
      const went = (await t.query(
        `select (select count(*)::int from property_messages m, tenants z where m.business_id = $1 and m.auto and m.status = 'sent' and z.tenant_id = wh_tenant()
                   and (m.sent_at at time zone z.timezone)::date = $2::date - 1) as emails,
                (select count(*)::int from property_letters l, tenants z where l.business_id = $1 and l.auto and l.status = 'sent' and z.tenant_id = wh_tenant()
                   and (l.sent_at at time zone z.timezone)::date = $2::date - 1) as letters,
                ($2::date - 1)::text as day`, [businessId, today])).rows[0];
      return { waiting, hours: settings.notify.waitingHours, emails: Number(went.emails), letters: Number(went.letters), day: went.day as string };
    });
    await tell(businessId, "waiting", found.waiting, (fresh) => ({ n: fresh, hours: found.hours }));
    if (found.emails + found.letters > 0) await tell(businessId, "auto_rollup", [`day:${found.day}`], () => ({ n: found.emails, letters: found.letters }));
  }

  return { newHouses, weekly, tick };
}

export type Notices = ReturnType<typeof createNotices>;
