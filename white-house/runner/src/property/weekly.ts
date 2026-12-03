import type { Tx } from "../control/db.js";
import { buyTitleAction, postLetterAction } from "../control/action-types.js";
import { DAY_MS, formatPounds, type PropertyMode } from "./common.js";

/**
 * The weekly summary for the client. Plain code: counts and lists read from the room's own rows, set out in fixed
 * words. No model reads or writes any of it, and it says nothing the rows do not hold (replies, for one, are not
 * known: the room never reads the client's mailbox). Viewings come first: they are what the room is measured by.
 * Then the leads by rating, and what was written to agents and owners: letters prepared, approved and posted.
 *
 * It names houses by their address, which is the client's own list. It never carries an owner's name or address,
 * an agent's email address, or the words of any email or letter.
 */

export interface WeeklyData {
  from: Date;
  to: Date;
  timezone: string;
  mode: PropertyMode;
  /**
   * Viewings, counted by when each was recorded. One that was cancelled is not counted as booked. `month` is the
   * 30 days to `to`, so it can never be fewer than the week's.
   */
  viewings: { week: number; month: number; total: number; done: number; upcoming: { house: string; at: Date }[] };
  /** The short list: the houses with a full costed sheet. */
  houses: { total: number; onMarket: number; offMarket: number; added: number };
  /** The leads on the list, by each rating; those new this week; and those kept that the newest list no longer names. */
  leads: { total: number; onMarket: number; offMarket: number; added: number; offList: number; sell: Record<number, number>; profit: Record<number, number> };
  interested: string[];
  passed: { house: string; reason: string }[];
  emails: { sent: string[]; dryRun: string[]; waiting: number; failed: number };
  /**
   * `prepared`: drafted this week. `approved`: given the client's yes this week (in dry run, recorded and nothing
   * more; in live mode it counts even if the letter has not gone yet). `postedCount` and `dryRunCount` are of all of them; `posted` and `dryRun` name the first few.
   */
  letters: { prepared: number; approved: number; postedCount: number; posted: string[]; dryRunCount: number; dryRun: string[]; waiting: number; failed: number };
  /** Pence. */
  spent: { titles: number; post: number };
}

const KIND_WORDS: Record<string, string> = { enquire: "enquiry", viewing: "viewing request", offer: "offer" };
const pence = (n: number): string => `£${(n / 100).toFixed(2)}`;
/** "This month" in the summary: the 30 days up to when it is written, as the week is the seven days up to it. */
const MONTH_DAYS = 30;
/** The most viewings still to come that a summary names. The count beside them is always of all of them. */
const MAX_UPCOMING = 10;
/** The most letters a summary names by address under one heading. Letters are prepared by the hundred. */
const MAX_NAMED = 10;

/** Read the week from the room's rows. `to` is now; the week is the seven days before it. */
export async function gatherWeekly(tx: Tx, businessId: string, to: Date, mode: PropertyMode): Promise<WeeklyData> {
  const from = new Date(to.getTime() - 7 * DAY_MS);
  const span = [businessId, from, to];
  const timezone = ((await tx.query("select timezone from tenants where tenant_id = wh_tenant()")).rows[0]?.timezone as string | undefined) ?? "Europe/London";
  const houses = (await tx.query(
    `select count(*)::int as total, count(*) filter (where market = 'on')::int as on_market, count(*) filter (where market = 'off')::int as off_market,
            count(*) filter (where created_at >= $2 and created_at < $3)::int as added
       from properties where business_id = $1 and sheet is not null`, span)).rows[0];
  const leads = (await tx.query(
    `select count(*) filter (where on_list)::int as total, count(*) filter (where on_list and market = 'on')::int as on_market, count(*) filter (where on_list and market = 'off')::int as off_market,
            count(*) filter (where on_list and lead_added_at >= $2 and lead_added_at < $3)::int as added, count(*) filter (where not on_list)::int as off_list
       from properties where business_id = $1 and lead is not null`, span)).rows[0];
  const rated = (await tx.query(
    `select 'sell' as rating, sell_rating as n, count(*)::int as leads from properties where business_id = $1 and lead is not null and on_list group by sell_rating
     union all
     select 'profit', profit_rating, count(*)::int from properties where business_id = $1 and lead is not null and on_list group by profit_rating`, [businessId])).rows;
  const byRating = (which: string): Record<number, number> => Object.fromEntries(rated.filter((r) => r.rating === which).map((r) => [Number(r.n), Number(r.leads)]));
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
  // Letters are counted in the database and only the first few are named: there may be hundreds in a week.
  const letters = (await tx.query(
    `select count(*) filter (where created_at >= $2 and created_at < $3 and not (status = 'not_sent' and not_sent_reason = 'replaced_by_a_newer_draft'))::int as prepared,
            count(*) filter (where status = 'sent' and sent_at >= $2 and sent_at < $3)::int as posted,
            count(*) filter (where status = 'approved_not_sent' and decided_at >= $2 and decided_at < $3)::int as dry_run,
            count(*) filter (where status in ('waiting', 'draft'))::int as waiting,
            count(*) filter (where status = 'failed' and updated_at >= $2 and updated_at < $3)::int as failed,
            coalesce(sum(cost_pence) filter (where status = 'sent' and sent_at >= $2 and sent_at < $3), 0)::int as post_pence
       from property_letters where business_id = $1`, span)).rows[0];
  // A yes given this week, counted where the yes itself is kept: it still counts if the letter then waited so long (for the day's cap, say) that the yes ran out.
  const approved = Number((await tx.query(
    "select count(*)::int as n from approvals where business_id = $1 and action_type = $4 and approved_payload_hash is not null and decided_at >= $2 and decided_at < $3", [...span, postLetterAction.name])).rows[0].n);
  const namedLetters = async (status: string, at: string): Promise<string[]> => (await tx.query(
    `select p.address, p.postcode from property_letters l join properties p on p.property_id = l.property_id
      where l.business_id = $1 and l.status = $4 and l.${at} >= $2 and l.${at} < $3 order by l.${at}, l.property_letter_id limit ${MAX_NAMED}`, [...span, status])).rows.map(name);
  const within = (at: Date | null) => at !== null && at.getTime() >= from.getTime() && at.getTime() < to.getTime();
  const emailLine = (m: { kind: string; offer_amount: number | null; address: string; postcode: string }) =>
    `${name(m)} (${m.kind === "offer" && m.offer_amount !== null ? `offer of ${formatPounds(Number(m.offer_amount))}` : (KIND_WORDS[m.kind] ?? m.kind)})`;
  const titles = (await tx.query(
    "select coalesce(sum(cap_units), 0)::float as pence from actions where business_id = $1 and action_type = $4 and status = 'executed' and executed_at >= $2 and executed_at < $3",
    [...span, buyTitleAction.name])).rows[0];
  const viewed = (await tx.query(
    `select count(*) filter (where status <> 'cancelled' and created_at >= $2)::int as week,
            count(*) filter (where status <> 'cancelled' and created_at >= $4)::int as month,
            count(*) filter (where status <> 'cancelled')::int as total,
            count(*) filter (where status = 'done')::int as done
       from property_viewings where business_id = $1 and created_at < $3`, [...span, new Date(to.getTime() - MONTH_DAYS * DAY_MS)])).rows[0];
  const upcoming = (await tx.query(
    `select v.viewing_at, p.address, p.postcode from property_viewings v join properties p on p.property_id = v.property_id
      where v.business_id = $1 and v.status = 'booked' and v.viewing_at >= $2 order by v.viewing_at, v.property_viewing_id limit 1000`, [businessId, to])).rows;
  return {
    from, to, timezone, mode,
    viewings: { week: viewed.week, month: viewed.month, total: viewed.total, done: viewed.done, upcoming: upcoming.map((v) => ({ house: name(v), at: v.viewing_at as Date })) },
    houses: { total: houses.total, onMarket: houses.on_market, offMarket: houses.off_market, added: houses.added },
    leads: { total: leads.total, onMarket: leads.on_market, offMarket: leads.off_market, added: leads.added, offList: leads.off_list, sell: byRating("sell"), profit: byRating("profit") },
    interested: decisions.filter((d) => d.decision === "interested").map(name),
    passed: decisions.filter((d) => d.decision === "pass").map((d) => ({ house: name(d), reason: String(d.reason ?? "").replace(/\s+/g, " ").trim() })),
    emails: {
      sent: emails.filter((m) => m.status === "sent" && within(m.sent_at)).map(emailLine),
      dryRun: emails.filter((m) => m.status === "approved_not_sent" && within(m.decided_at)).map(emailLine),
      waiting: emails.filter((m) => m.status === "waiting" || m.status === "draft").length,
      failed: emails.filter((m) => m.status === "failed" && within(m.updated_at)).length,
    },
    letters: {
      prepared: letters.prepared, approved,
      postedCount: letters.posted, posted: await namedLetters("sent", "sent_at"),
      dryRunCount: letters.dry_run, dryRun: await namedLetters("approved_not_sent", "decided_at"),
      waiting: letters.waiting, failed: letters.failed,
    },
    spent: { titles: Math.round(Number(titles.pence)), post: Number(letters.post_pence) },
  };
}

const longDay = (at: Date, timezone: string, year: boolean): string => {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, weekday: "long", day: "numeric", month: "long", year: "numeric" }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("month")}${year ? ` ${get("year")}` : ""}`;
};

/** A day and a time as the client reads them: "Saturday 5 December at 10:30". */
const dayAndTime = (at: Date, timezone: string): string =>
  `${longDay(at, timezone, false)} at ${new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at)}`;

export const weeklyTitle = (to: Date, timezone: string): string => `Weekly summary, week to ${longDay(to, timezone, true)}`;

/** The summary as Markdown. Fixed words, the week's figures, and the houses by address. */
export function renderWeekly(d: WeeklyData): string {
  const list = (items: string[]) => items.map((i) => `  - ${i}`);
  const dry = d.mode === "dry_run";
  const n = (count: number) => count.toLocaleString("en-GB");
  /** The first few by address, and how many more there are. */
  const named = (items: string[], total: number) => [...list(items), ...(total > items.length ? list([`and ${n(total - items.length)} more`]) : [])];
  /** Leads at each rating that has any, best first. */
  const ratings = (by: Record<number, number>) => list([5, 4, 3, 2, 1].filter((r) => (by[r] ?? 0) > 0).map((r) => `${r} of 5: ${n(by[r] as number)}`));
  return [
    `# ${weeklyTitle(d.to, d.timezone)}`,
    "",
    `Covers ${longDay(d.from, d.timezone, false)} to ${longDay(d.to, d.timezone, true)}. Written by plain code from this room's own records.`,
    "",
    ...(dry ? ["**Dry run.** Nothing was sent or posted this week. Where you said yes, the yes was recorded and that is all.", ""] : []),
    "## Viewings",
    "",
    `- Booked this week: ${d.viewings.week}`,
    `- Booked in the last ${MONTH_DAYS} days: ${d.viewings.month}`,
    `- Booked in total: ${d.viewings.total}`,
    `- Done so far: ${d.viewings.done}`,
    `- Coming up: ${d.viewings.upcoming.length}`,
    ...list(d.viewings.upcoming.slice(0, MAX_UPCOMING).map((v) => `${v.house}, ${dayAndTime(v.at, d.timezone)}`)),
    ...(d.viewings.upcoming.length > MAX_UPCOMING ? list([`and ${d.viewings.upcoming.length - MAX_UPCOMING} more`]) : []),
    "",
    "## Houses",
    "",
    `- On your list: ${d.houses.total} (${d.houses.onMarket} on the market, ${d.houses.offMarket} not)`,
    `- New this week: ${d.houses.added}`,
    "",
    // The leads, once the room has any.
    ...(d.leads.total + d.leads.offList > 0 ? [
      "## Leads",
      "",
      `- On your list: ${n(d.leads.total)} (${n(d.leads.onMarket)} for sale, ${n(d.leads.offMarket)} not)`,
      `- New this week: ${n(d.leads.added)}`,
      ...(d.leads.offList > 0 ? [`- No longer on your list: ${n(d.leads.offList)}`] : []),
      "- By how likely they are to sell:",
      ...ratings(d.leads.sell),
      "- By profit:",
      ...ratings(d.leads.profit),
      "",
    ] : []),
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
    `- Prepared: ${n(d.letters.prepared)}`,
    `- Approved: ${n(d.letters.approved)}`,
    `- Posted: ${n(d.letters.postedCount)}`,
    ...named(d.letters.posted, d.letters.postedCount),
    ...(dry || d.letters.dryRunCount > 0 ? [`- Approved in dry run, not posted: ${n(d.letters.dryRunCount)}`, ...named(d.letters.dryRun, d.letters.dryRunCount)] : []),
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
