import type { Tx } from "../control/db.js";
import { buyTitleAction } from "../control/action-types.js";
import { DAY_MS, formatPounds, type PropertyMode } from "./common.js";

/**
 * The weekly summary for the client. Plain code: counts and lists read from the room's own rows, set out in fixed
 * words. No model reads or writes any of it, and it says nothing the rows do not hold (replies, for one, are not
 * known: the room never reads the client's mailbox).
 *
 * It names houses by their address, which is the client's own list. It never carries an owner's name or address,
 * an agent's email address, or the words of any email or letter.
 */

export interface WeeklyData {
  from: Date;
  to: Date;
  timezone: string;
  mode: PropertyMode;
  houses: { total: number; onMarket: number; offMarket: number; added: number };
  interested: string[];
  passed: { house: string; reason: string }[];
  emails: { sent: string[]; dryRun: string[]; waiting: number; failed: number };
  letters: { posted: string[]; dryRun: string[]; waiting: number; failed: number };
  /** Pence. */
  spent: { titles: number; post: number };
}

const KIND_WORDS: Record<string, string> = { enquire: "enquiry", viewing: "viewing request", offer: "offer" };
const pence = (n: number): string => `£${(n / 100).toFixed(2)}`;

/** Read the week from the room's rows. `to` is now; the week is the seven days before it. */
export async function gatherWeekly(tx: Tx, businessId: string, to: Date, mode: PropertyMode): Promise<WeeklyData> {
  const from = new Date(to.getTime() - 7 * DAY_MS);
  const span = [businessId, from, to];
  const timezone = ((await tx.query("select timezone from tenants where tenant_id = wh_tenant()")).rows[0]?.timezone as string | undefined) ?? "Europe/London";
  const houses = (await tx.query(
    `select count(*)::int as total, count(*) filter (where market = 'on')::int as on_market, count(*) filter (where market = 'off')::int as off_market,
            count(*) filter (where created_at >= $2 and created_at < $3)::int as added
       from properties where business_id = $1`, span)).rows[0];
  // Each house's latest decision of the week.
  const decisions = (await tx.query(
    `select distinct on (d.property_id) d.decision, d.reason, p.address, p.postcode, d.created_at
       from property_decisions d join properties p on p.property_id = d.property_id
      where d.business_id = $1 and d.created_at >= $2 and d.created_at < $3
      order by d.property_id, d.created_at desc, d.property_decision_id desc`, span)).rows
    .sort((a, b) => (a.created_at as Date).getTime() - (b.created_at as Date).getTime());
  const name = (r: { address: string; postcode: string }) => `${r.address}, ${r.postcode}`;
  const emails = (await tx.query(
    `select m.status, m.kind, m.offer_amount, m.sent_at, m.decided_at, m.updated_at, p.address, p.postcode
       from property_messages m join properties p on p.property_id = m.property_id
      where m.business_id = $1 order by coalesce(m.sent_at, m.decided_at, m.updated_at), m.property_message_id`, [businessId])).rows;
  const letters = (await tx.query(
    `select l.status, l.cost_pence, l.sent_at, l.decided_at, l.updated_at, p.address, p.postcode
       from property_letters l join properties p on p.property_id = l.property_id
      where l.business_id = $1 order by coalesce(l.sent_at, l.decided_at, l.updated_at), l.property_letter_id`, [businessId])).rows;
  const within = (at: Date | null) => at !== null && at.getTime() >= from.getTime() && at.getTime() < to.getTime();
  const emailLine = (m: { kind: string; offer_amount: number | null; address: string; postcode: string }) =>
    `${name(m)} (${m.kind === "offer" && m.offer_amount !== null ? `offer of ${formatPounds(Number(m.offer_amount))}` : (KIND_WORDS[m.kind] ?? m.kind)})`;
  const titles = (await tx.query(
    "select coalesce(sum(cap_units), 0)::float as pence from actions where business_id = $1 and action_type = $4 and status = 'executed' and executed_at >= $2 and executed_at < $3",
    [...span, buyTitleAction.name])).rows[0];
  const posted = letters.filter((l) => l.status === "sent" && within(l.sent_at));
  return {
    from, to, timezone, mode,
    houses: { total: houses.total, onMarket: houses.on_market, offMarket: houses.off_market, added: houses.added },
    interested: decisions.filter((d) => d.decision === "interested").map(name),
    passed: decisions.filter((d) => d.decision === "pass").map((d) => ({ house: name(d), reason: String(d.reason ?? "").replace(/\s+/g, " ").trim() })),
    emails: {
      sent: emails.filter((m) => m.status === "sent" && within(m.sent_at)).map(emailLine),
      dryRun: emails.filter((m) => m.status === "approved_not_sent" && within(m.decided_at)).map(emailLine),
      waiting: emails.filter((m) => m.status === "waiting" || m.status === "draft").length,
      failed: emails.filter((m) => m.status === "failed" && within(m.updated_at)).length,
    },
    letters: {
      posted: posted.map(name),
      dryRun: letters.filter((l) => l.status === "approved_not_sent" && within(l.decided_at)).map(name),
      waiting: letters.filter((l) => l.status === "waiting" || l.status === "draft").length,
      failed: letters.filter((l) => l.status === "failed" && within(l.updated_at)).length,
    },
    spent: { titles: Math.round(Number(titles.pence)), post: posted.reduce((sum, l) => sum + Number(l.cost_pence ?? 0), 0) },
  };
}

const longDay = (at: Date, timezone: string, year: boolean): string => {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, weekday: "long", day: "numeric", month: "long", year: "numeric" }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("month")}${year ? ` ${get("year")}` : ""}`;
};

export const weeklyTitle = (to: Date, timezone: string): string => `Weekly summary, week to ${longDay(to, timezone, true)}`;

/** The summary as Markdown. Fixed words, the week's figures, and the houses by address. */
export function renderWeekly(d: WeeklyData): string {
  const list = (items: string[]) => items.map((i) => `  - ${i}`);
  const dry = d.mode === "dry_run";
  return [
    `# ${weeklyTitle(d.to, d.timezone)}`,
    "",
    `Covers ${longDay(d.from, d.timezone, false)} to ${longDay(d.to, d.timezone, true)}. Written by plain code from this room's own records.`,
    "",
    ...(dry ? ["**Dry run.** Nothing was sent or posted this week. Where you said yes, the yes was recorded and that is all.", ""] : []),
    "## Houses",
    "",
    `- On your list: ${d.houses.total} (${d.houses.onMarket} on the market, ${d.houses.offMarket} not)`,
    `- New this week: ${d.houses.added}`,
    "",
    "## Your decisions this week",
    "",
    `- Interested: ${d.interested.length}`,
    ...list(d.interested),
    `- Passed on: ${d.passed.length}`,
    ...list(d.passed.map((p) => `${p.house}. Your reason: ${p.reason}`)),
    "",
    "## Emails to estate agents",
    "",
    `- Sent: ${d.emails.sent.length}`,
    ...list(d.emails.sent),
    ...(dry || d.emails.dryRun.length > 0 ? [`- Approved in dry run, not sent: ${d.emails.dryRun.length}`, ...list(d.emails.dryRun)] : []),
    `- Drafted and not yet approved: ${d.emails.waiting}`,
    `- Failed to send: ${d.emails.failed}`,
    "- Replies: not known. This room does not read your mailbox. Replies come to your own inbox.",
    "",
    "## Letters to owners",
    "",
    `- Posted: ${d.letters.posted.length}`,
    ...list(d.letters.posted),
    ...(dry || d.letters.dryRun.length > 0 ? [`- Approved in dry run, not posted: ${d.letters.dryRun.length}`, ...list(d.letters.dryRun)] : []),
    `- Drafted and not yet approved: ${d.letters.waiting}`,
    `- Failed to post: ${d.letters.failed}`,
    "",
    "## Money spent this week",
    "",
    `- Titles: ${pence(d.spent.titles)}`,
    `- Post: ${pence(d.spent.post)}`,
    "",
  ].join("\n");
}
