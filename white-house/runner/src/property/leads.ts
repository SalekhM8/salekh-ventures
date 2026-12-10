import { createHash } from "node:crypto";
import { z } from "zod";
import type { Tx } from "../control/db.js";
import { canonicalJson } from "../control/hash.js";
import { addressKey, isOwner, POSTCODE, roomEvent, type Answer, type PropertyDeps, type Row } from "./common.js";
import type { Member } from "../control/members.js";

/**
 * Leads: every house in the client's area, each one rated, in rank order. Thousands of them, where the short list
 * is a handful. A lead and a house on the short list are the SAME ROW in `properties` (migration 0028): a lead has
 * the two ratings with the reason for each, the signs, the cautions and a suggested next step; a house on the short
 * list has a full costed sheet as well. Whatever a client can do to a house, they do to a lead by the same code.
 *
 *   - checked whole            a call is checked before any of it is stored: one lead that does not fit and nothing
 *                              is imported. An unknown field is refused, so nothing unexpected rides in
 *   - NO PERSON'S DETAILS      a lead has no field for a name, a telephone number or an email address, and its
 *                              sentences are refused if one is written into them. The owner of a house that is not
 *                              for sale is a private individual: the room never holds who they are
 *   - a price for sale only    a house for sale has its asking price, or the guide price of a lot at auction (the lead
 *                              says which; the row's own kind is "asking" for both: the price it is offered at). A
 *                              house that is not for sale has no price at all
 *   - known by its address     the same address key as the short list. Where two houses FOR SALE are printed with
 *                              one address (a road with no house number, listed twice), the second is told apart
 *                              by its listing link, so that both are kept
 *   - never deletes            a later list updates the leads it names and adds the new ones. When a list is said
 *                              to be COMPLETE, a lead it does not name is marked as no longer on the list: it is
 *                              kept and shown as such, and nothing is written to anybody about it
 *   - up to 2,000 a call       a list of 17,000 is sent in pieces under one version label, then marked complete
 *   - the owner's job          the client does not load their own leads
 */

export const NEXT_STEPS = ["Book a viewing", "Read the photos", "Confirm the house number with the agent", "Watch for a price cut", "Send a letter", "Hold", "None"] as const;
export type NextStep = (typeof NEXT_STEPS)[number];
export const MAX_LEADS_PER_CALL = 2000;
export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 200;

const text = (max: number) => z.string().max(max);
const line = (max: number) => text(max).min(1);
const pounds = z.number().int().nonnegative().max(1_000_000_000);
const rating = z.number().int().min(1).max(5);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a date is written 2026-12-03");

const common = {
  /** The address as printed: "12 Example Road, AB1 2CD". A house for sale with no number known: "Example Road, AB1 2CD". */
  a: text(120).min(8),
  pc: text(8).min(5),
  /** The house number, or "" when it is not known. */
  num: text(12),
  type: line(30),
  /** Floor area in square metres. */
  fa: z.number().finite().positive().max(100_000).nullable(),
  sell_rating: rating,
  sell_basis: line(400),
  profit_rating: rating,
  profit_basis: line(400),
  next: z.enum(NEXT_STEPS),
  /** 1 is the best. */
  rank: z.number().int().min(1).max(10_000_000),
  cautions: z.array(line(400)).max(10).optional(),
  /** Our estimate of what the house is worth as it stands, and done up; what the done-up figure was worked out from. */
  worth_now: pounds.nullable().optional(),
  done_up_value: pounds.nullable().optional(),
  done_up_from: text(200).nullable().optional(),
  /** The most to pay at each level of works (light, full, heavy). The person viewing picks the level they see. */
  most_to_pay_levels: z.array(z.strictObject({ label: line(60), per_m2: pounds, works: pounds, max_price: pounds })).min(1).max(5).optional(),
};

const onMarket = z.strictObject({
  ...common,
  market: z.literal("on"),
  price: pounds.positive(),
  /** What the price is: the agent's asking price, or the guide price of a lot at auction. Nothing else is a price for a house for sale. */
  price_kind: z.enum(["asking", "auction guide"]),
  url: z.string().url().max(500).startsWith("https://").nullable(),
  lists: z.array(line(60)).max(20),
  days_on_market: z.number().int().nonnegative().max(100_000).nullable(),
  /** What the photos on the agent's own page show, and where and when they were seen. Present when the house has been checked. */
  seen: z.array(line(400)).max(8).nullable().optional(),
  seen_note: text(200).nullable().optional(),
  most_to_pay: pounds.nullable().optional(),
  why: z.array(line(400)).max(10).optional(),
  /**
   * The evidence a sourcing desk shows beside the figures. All optional: a list that carries none is as before.
   *   profit_levels   the profit at the price, at each level of works: after stamp duty, legal, selling costs, any
   *                   buyer's fees and the works. `low` and `high`: the same if the done-up value is 15% out either way
   *   seen_level      which of those levels the photos show (the label, as in most_to_pay_levels). null: nobody could tell
   *   street          the street's name, and `street_sales`: sales of the same type on it from the Land Registry
   *                   (`d` the month, `n` the house's number or name, `p` the price)
   */
  profit_levels: z.array(z.strictObject({
    label: line(60), works: pounds, profit: z.number().int().min(-1_000_000_000).max(1_000_000_000), ret: z.number().finite().min(-10).max(100),
    low: z.number().int().min(-1_000_000_000).max(1_000_000_000), high: z.number().int().min(-1_000_000_000).max(1_000_000_000),
    stamp_duty: pounds, legal: pounds, selling: pounds, fees: pounds,
  })).min(1).max(5).optional(),
  seen_level: line(60).nullable().optional(),
  street: text(80).optional(),
  street_sales: z.array(z.strictObject({ d: z.string().regex(/^\d{4}-\d{2}$/, "a month is written 2026-12"), n: text(40), p: pounds })).max(8).optional(),
  /**
   * An auction lot that did not sell, put back on the list for 30 days after its sale (strategy/property/code/auctions/unsold.py).
   * What happened (the auctioneer's own page, and the price it can be bought for now if the page states one) beside what was said
   * before the sale (the last prediction written before the auction day: the ceiling, the rating, the level of works, the done-up
   * value). `room` is the ceiling less the price now; `matches`: the lead it carries is the one the prediction was made from.
   */
  unsold: z.strictObject({
    auction_date: day, read_on: day, note: text(300), available: pounds.positive().nullable(), guide: pounds.nullable(), ceiling: pounds.positive(),
    rating, level: line(60).nullable(), done_up: pounds.nullable(), predicted: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, "a time is written 2026-12-08T12:27"),
    works: pounds.nullable(), fees: pounds.nullable(), room: z.number().int().min(-1_000_000_000).max(1_000_000_000).nullable(), room_pct: z.number().int().min(-1000).max(100).nullable(),
    matches: z.boolean(), open_questions: z.array(line(300)).max(5),
  }).optional(),
});

const offMarket = z.strictObject({
  ...common,
  market: z.literal("off"),
  council: line(80),
  band: text(4),
  certificate_date: day.nullable(),
  last_sale: day.nullable(),
  signs: z.array(line(400)).max(10),
  cautions: z.array(line(400)).max(10),
  points: z.number().int().min(0).max(1000).nullable(),
});

export const leadSchema = z.discriminatedUnion("market", [onMarket, offMarket]);
export type Lead = z.infer<typeof leadSchema>;

const VERSION = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;
/** An email address or a UK telephone number written into a sentence. A lead carries neither, ever. */
const EMAIL_IN_TEXT = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const PHONE_IN_TEXT = /(?:\+44\s?\d|\b0\d)[\d\s-]{8,13}\b/;
const carriesContact = (value: string): boolean => EMAIL_IN_TEXT.test(value) || PHONE_IN_TEXT.test(value);

/** Every sentence of a lead, to be looked through for a person's contact details. */
function sentences(lead: Lead): string[] {
  const lists = lead.market === "on" ? [lead.seen ?? [], lead.why ?? [], lead.cautions ?? [], [lead.seen_note ?? ""], [lead.unsold?.note ?? ""], lead.unsold?.open_questions ?? []] : [lead.signs, lead.cautions];
  return [lead.sell_basis, lead.profit_basis, lead.type, lead.done_up_from ?? "", ...lists.flat()];
}

export interface ParsedLead {
  address: string;
  postcode: string;
  /** The address key, as for a house on the short list. */
  key: string;
  market: "on" | "off";
  /** Whole pounds, for a house that is for sale. */
  price: number | null;
  url: string | null;
  council: string | null;
  lead: Lead;
}

/** The key of a second house for sale printed with the same address: the address key and a mark of its own listing link. */
export const listingKey = (key: string, url: string): string => `${key} listing ${createHash("sha256").update(url).digest("hex").slice(0, 12)}`;

type Parsed = { ok: true; version: string; leads: ParsedLead[]; complete: boolean } | { ok: false; reason: string };

/** Check one call of the import: `{ version, leads, complete }`. `ok: false` says what is wrong, naming the lead by its place. */
export function parseLeads(body: unknown): Parsed {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, reason: "the body must be { version, leads, complete }" };
  const b = body as Record<string, unknown>;
  const extra = Object.keys(b).filter((k) => !["version", "leads", "complete"].includes(k));
  if (extra.length > 0) return { ok: false, reason: `the body takes version, leads and complete, and nothing else: ${extra.slice(0, 3).join(", ")}` };
  if (typeof b.version !== "string" || !VERSION.test(b.version)) return { ok: false, reason: "the leads need a version, for example leads_v1 (letters, digits, spaces, dots, dashes; at most 60 characters)" };
  if (b.complete !== undefined && typeof b.complete !== "boolean") return { ok: false, reason: "complete must be true or false" };
  const complete = b.complete === true;
  const list = b.leads === undefined ? [] : b.leads;
  if (!Array.isArray(list) || list.length > MAX_LEADS_PER_CALL) return { ok: false, reason: `leads must be a JSON list of at most ${MAX_LEADS_PER_CALL.toLocaleString("en-GB")} leads` };
  if (list.length === 0 && !complete) return { ok: false, reason: "there are no leads in this call, and it does not mark the list complete" };
  const leads: ParsedLead[] = [];
  const seen = new Map<string, { market: string; url: string | null }[]>();
  for (const [index, raw] of list.entries()) {
    const where = `lead ${index + 1}`;
    const parsed = leadSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const unknown = issue?.code === "unrecognized_keys" ? ` (${(issue as { keys?: string[] }).keys?.slice(0, 3).join(", ")})` : "";
      return { ok: false, reason: `${where}: ${issue?.path.length ? `${issue.path.join(".")}: ` : ""}${issue?.message ?? "does not fit"}${unknown}` };
    }
    const lead = parsed.data;
    const cut = lead.a.lastIndexOf(",");
    const address = cut > 0 ? lead.a.slice(0, cut).trim().replace(/\s+/g, " ") : "";
    const postcode = cut > 0 ? lead.a.slice(cut + 1).trim().toUpperCase().replace(/\s+/g, " ") : "";
    if (address.length < 3 || !POSTCODE.test(postcode)) return { ok: false, reason: `${where}: the address must end with a comma and a postcode` };
    if (lead.pc.trim().toUpperCase().replace(/\s+/g, " ") !== postcode) return { ok: false, reason: `${where}: pc is not the postcode the address ends with` };
    if (sentences(lead).some(carriesContact)) return { ok: false, reason: `${where}: a lead must not carry an email address or a telephone number` };
    const key = addressKey(address, postcode);
    const url = lead.market === "on" ? lead.url : null;
    // The same address twice is a mistake, unless both are for sale with different listing links: two listings on one road.
    const before = seen.get(key) ?? [];
    if (before.some((o) => o.market !== "on" || lead.market !== "on" || o.url === null || url === null || o.url === url)) return { ok: false, reason: `${where}: the same address is in the list twice` };
    seen.set(key, [...before, { market: lead.market, url }]);
    leads.push({ address, postcode, key, market: lead.market, price: lead.market === "on" ? lead.price : null, url, council: lead.market === "off" ? lead.council : null, lead });
  }
  return { ok: true, version: b.version, leads, complete };
}

export interface LeadImportCounts { version: string; total: number; added: number; changed: number; unchanged: number; onMarket: number; offMarket: number; complete: boolean; dropped: number | null }

interface Held { property_id: string; address_key: string; market: string; price: number | null; price_kind: string | null; listing_url: string | null; lead: Lead | null; lead_version: string | null; on_list: boolean }

/**
 * Store one checked call: add the new leads, bring those it names up to date, and write down that this version
 * named them. Never deletes. Two statements for the whole call, however many leads it holds.
 */
export async function storeLeads(tx: Tx, input: { tenantId: string; businessId: string; version: string; leads: ParsedLead[]; now: Date }): Promise<Pick<LeadImportCounts, "total" | "added" | "changed" | "unchanged" | "onMarket" | "offMarket">> {
  const counts = { total: input.leads.length, added: 0, changed: 0, unchanged: 0, onMarket: 0, offMarket: 0 };
  if (input.leads.length === 0) return counts;
  const keys = [...new Set(input.leads.flatMap((l) => (l.url ? [l.key, listingKey(l.key, l.url)] : [l.key])))];
  const held = new Map<string, Held>();
  const found = await tx.query(
    "select property_id, address_key, market, price, price_kind, listing_url, lead, lead_version, on_list from properties where business_id = $1 and address_key = any ($2::text[]) for update", [input.businessId, keys]);
  for (const r of found.rows) held.set(r.address_key as string, { ...(r as Held), price: r.price === null ? null : Number(r.price) });

  const added: Row[] = [];
  const updated: Row[] = [];
  for (const l of input.leads) {
    counts[l.market === "on" ? "onMarket" : "offMarket"] += 1;
    // Which row this lead is. Its own listing's row if it has one; else the address's row, unless that row is another
    // listing already named by this same version, in which case this is a second house for sale at one printed address.
    const own = l.url ? held.get(listingKey(l.key, l.url)) : undefined;
    const atAddress = held.get(l.key);
    const second = !own && atAddress !== undefined && l.url !== null && atAddress.lead_version === input.version && atAddress.market === "on" && atAddress.listing_url !== null && atAddress.listing_url !== l.url;
    const row = own ?? (second ? undefined : atAddress);
    const key = own ? own.address_key : second ? listingKey(l.key, l.url as string) : l.key;
    const base = { address_key: key, lead: l.lead, rank: l.lead.rank, sell: l.lead.sell_rating, profit: l.lead.profit_rating, next: l.lead.next, council: l.council };
    if (!row) {
      added.push({ ...base, address: l.address, postcode: l.postcode, market: l.market, price: l.price, price_kind: l.market === "on" ? "asking" : null, listing_url: l.url });
      held.set(key, { property_id: "", address_key: key, market: l.market, price: l.price, price_kind: l.market === "on" ? "asking" : null, listing_url: l.url, lead: l.lead, lead_version: input.version, on_list: true });
      counts.added += 1;
      continue;
    }
    // The newest list says whether the house is for sale. For sale: the asking price and the listing link are the
    // lead's. Not for sale: there is no listing and no agent, and a valuation from the short list (if any) is kept.
    const valued = row.price_kind === "its value today";
    const price = l.market === "on" ? l.price : valued ? row.price : null;
    const priceKind = l.market === "on" ? "asking" : valued ? "its value today" : null;
    const same = row.lead !== null && row.on_list && row.market === l.market && row.price === price && (row.listing_url ?? null) === l.url && canonicalJson(row.lead) === canonicalJson(l.lead);
    counts[same ? "unchanged" : "changed"] += 1;
    updated.push({ ...base, property_id: row.property_id, market: l.market, price, price_kind: priceKind, listing_url: l.url, changed: !same });
    held.set(key, { ...row, market: l.market, price, price_kind: priceKind, listing_url: l.url, lead: l.lead, lead_version: input.version, on_list: true });
  }

  if (added.length > 0) {
    await tx.query(
      `insert into properties (tenant_id, business_id, address, postcode, address_key, market, price, price_kind, listing_url, lead, lead_version, lead_rank, sell_rating, profit_rating, next_step, council, lead_added_at, created_at, updated_at)
       select $1, $2, x.address, x.postcode, x.address_key, x.market, x.price, x.price_kind, x.listing_url, x.lead, $3, x.rank, x.sell, x.profit, x.next, x.council, $4, $4, $4
         from jsonb_to_recordset($5::jsonb) as x(address text, postcode text, address_key text, market text, price integer, price_kind text, listing_url text, lead jsonb, rank integer, sell smallint, profit smallint, next text, council text)`,
      [input.tenantId, input.businessId, input.version, input.now, JSON.stringify(added)]);
  }
  if (updated.length > 0) {
    // A house that has left the market has no agent to write to: what a person typed for it is cleared, as the short list's import does.
    await tx.query(
      `update properties p
          set market = x.market, price = x.price, price_kind = x.price_kind, listing_url = x.listing_url,
              agent_name = case when x.market = 'off' then null else p.agent_name end, agent_email = case when x.market = 'off' then null else p.agent_email end,
              agent_source = case when x.market = 'off' then null else p.agent_source end, agent_typed_by = case when x.market = 'off' then null else p.agent_typed_by end,
              lead = x.lead, lead_version = $2, lead_rank = x.rank, sell_rating = x.sell, profit_rating = x.profit, next_step = x.next, council = x.council, on_list = true,
              lead_added_at = coalesce(p.lead_added_at, $3), updated_at = case when x.changed then $3 else p.updated_at end
         from jsonb_to_recordset($1::jsonb) as x(property_id uuid, market text, price integer, price_kind text, listing_url text, lead jsonb, rank integer, sell smallint, profit smallint, next text, council text, changed boolean)
        where p.property_id = x.property_id`,
      [JSON.stringify(updated), input.version, input.now]);
  }
  return counts;
}

/** Write down what a call did under its version, making the version's row if this is its first call. */
async function noteImport(tx: Tx, input: { tenantId: string; businessId: string; version: string; leads: number; now: Date }): Promise<void> {
  await tx.query(
    `insert into property_lead_imports (tenant_id, business_id, version, leads, calls, started_at, updated_at) values ($1, $2, $3, $4, 1, $5, $5)
     on conflict (tenant_id, business_id, version) do update set leads = property_lead_imports.leads + excluded.leads, calls = property_lead_imports.calls + 1, updated_at = excluded.updated_at`,
    [input.tenantId, input.businessId, input.version, input.leads, input.now]);
}

/**
 * Say that a version of the list is whole. Every lead it did not name drops off the list (kept, flagged). Refused
 * for a version that named no leads, or that is not the newest: a slip in the label must not take every lead off.
 */
export async function completeLeads(tx: Tx, input: { businessId: string; version: string; memberId: string; now: Date }): Promise<{ ok: true; dropped: number; added: number } | { ok: false; reason: string }> {
  const row = (await tx.query("select version, leads, seq, started_at from property_lead_imports where business_id = $1 and version = $2 for update", [input.businessId, input.version])).rows[0];
  if (!row || Number(row.leads) === 0) return { ok: false, reason: "no_leads_under_that_version" };
  const newer = await tx.query("select 1 from property_lead_imports where business_id = $1 and seq > $2 limit 1", [input.businessId, row.seq]);
  if (newer.rows.length > 0) return { ok: false, reason: "not_the_newest_version" };
  const dropped = await tx.query("update properties set on_list = false, updated_at = $3 where business_id = $1 and lead is not null and on_list and lead_version <> $2", [input.businessId, input.version, input.now]);
  const added = await tx.query("select count(*)::int as n from properties where business_id = $1 and lead_version = $2 and lead_added_at >= $3", [input.businessId, input.version, row.started_at]);
  await tx.query("update property_lead_imports set completed_at = $3, completed_by = $4, dropped = coalesce(dropped, 0) + $5, updated_at = $3 where business_id = $1 and version = $2",
    [input.businessId, input.version, input.now, input.memberId, dropped.rowCount ?? 0]);
  return { ok: true, dropped: dropped.rowCount ?? 0, added: Number(added.rows[0].n) };
}

// ---- reading ---------------------------------------------------------------------------

export interface LeadFilter {
  market: "on" | "off" | null;
  /** At least this rating. */
  minSell: number | null;
  minProfit: number | null;
  /** Exactly this rating: one cell of the counts board. */
  sellIs: number | null;
  profitIs: number | null;
  council: string | null;
  next: NextStep | null;
  /** Part of an address or a postcode, as typed. */
  q: string | null;
  decided: "interested" | "pass" | "undecided" | null;
  /** false: the leads that are no longer on the list. */
  onList: boolean;
  /** true: only the leads a letter could be prepared for now (see `readyForLetterSql`). */
  readyForLetter: boolean;
}

export const NO_FILTER: LeadFilter = { market: null, minSell: null, minProfit: null, sellIs: null, profitIs: null, council: null, next: null, q: null, decided: null, onList: true, readyForLetter: false };
const FILTER_KEYS = ["market", "sell", "profit", "sell_is", "profit_is", "council", "next", "q", "decided", "list", "ready"] as const;

/** The orders the list can be read in. The rank settles every tie, so a page is always the same page. */
export const SORTS = ["rank", "room", "value"] as const;
export type LeadSort = (typeof SORTS)[number];
const ORDER_BY: Record<LeadSort, string> = {
  // Best first: the list maker's own order.
  rank: "p.lead_rank, p.address_key",
  // Most room under the price: houses for sale by the most to pay less the asking price, largest first; the rest after them, best first.
  room: "p.room desc nulls last, p.lead_rank, p.address_key",
  // Highest done-up value first; those with no figure after them, best first.
  value: "p.done_up_value desc nulls last, p.lead_rank, p.address_key",
};

/** A letter that was set aside for one of these reasons does not count as a letter the house has had. */
export const NOT_A_LETTER = ["replaced_by_a_newer_draft", "batch_set_aside"];
/** The latest decision on a lead, as a piece of SQL over `p`. */
const LATEST_DECISION = "(select d.decision from property_decisions d where d.property_id = p.property_id order by d.created_at desc, d.property_decision_id desc limit 1)";
/**
 * A lead a letter can be prepared for now, as SQL over `p`: its house number is known, the client has not passed on
 * it, it has no letter already (drafted, waiting, approved or posted), and its own address is not on the
 * do-not-contact list. `reasons` is the parameter that holds NOT_A_LETTER. Letters prepared together are chosen by this.
 */
export const readyForLetterSql = (reasons: string): string => `coalesce(p.lead ->> 'num', '') <> ''
              and coalesce(${LATEST_DECISION}, '') <> 'pass'
              and not exists (select 1 from property_letters l where l.property_id = p.property_id and not (l.status = 'not_sent' and l.not_sent_reason = any (${reasons}::text[])))
              -- The house's own address on the do-not-contact list, keyed as postalKey() keys it.
              and not exists (select 1 from suppressions s where (s.business_id is null or s.business_id = p.business_id) and s.kind = 'postal_address'
                                 and s.value_key = trim(regexp_replace(lower(p.address || ' ' || p.postcode), '[^a-z0-9]+', ' ', 'g')))`;

/** A filter as it is asked for: by query string, or as the same names in a JSON body. An unknown name or value is refused. */
export function parseFilter(given: Record<string, unknown>, also: readonly string[] = []): { ok: true; filter: LeadFilter } | { ok: false; reason: string } {
  const extra = Object.keys(given).filter((k) => !(FILTER_KEYS as readonly string[]).includes(k) && !also.includes(k));
  if (extra.length > 0) return { ok: false, reason: `that is not something leads can be filtered by: ${extra.slice(0, 3).join(", ")}` };
  const f: LeadFilter = { ...NO_FILTER };
  const one = (key: string): string | null => { const v = given[key]; return v === undefined || v === null || v === "" ? null : String(v); };
  const stars = (key: string): number | null | false => { const v = one(key); return v === null ? null : /^[1-5]$/.test(v) ? Number(v) : false; };
  const market = one("market");
  if (market !== null && market !== "on" && market !== "off") return { ok: false, reason: "market must be on or off" };
  f.market = market;
  for (const [key, field] of [["sell", "minSell"], ["profit", "minProfit"], ["sell_is", "sellIs"], ["profit_is", "profitIs"]] as const) {
    const n = stars(key);
    if (n === false) return { ok: false, reason: `${key} must be a rating from 1 to 5` };
    f[field] = n;
  }
  const council = one("council");
  if (council !== null && council.length > 80) return { ok: false, reason: "council is too long" };
  f.council = council;
  const next = one("next");
  if (next !== null && !(NEXT_STEPS as readonly string[]).includes(next)) return { ok: false, reason: "next must be one of the next steps" };
  f.next = next as NextStep | null;
  const q = one("q");
  if (q !== null && q.length > 80) return { ok: false, reason: "q must be at most 80 characters" };
  f.q = q && q.toLowerCase().replace(/[^a-z0-9]+/g, "") ? q.trim() : null;
  const decided = one("decided");
  if (decided !== null && decided !== "interested" && decided !== "pass" && decided !== "undecided") return { ok: false, reason: "decided must be interested, pass or undecided" };
  f.decided = decided;
  const list = one("list");
  if (list !== null && list !== "on" && list !== "off") return { ok: false, reason: "list must be on or off" };
  f.onList = list !== "off";
  const ready = one("ready");
  if (ready !== null && ready !== "letter") return { ok: false, reason: "ready must be letter" };
  f.readyForLetter = ready === "letter";
  return { ok: true, filter: f };
}

/** The filter as SQL over `properties p`. `params` is added to; the first parameter must already be the floor. */
export function filterSql(f: LeadFilter, params: unknown[]): string {
  const where = ["p.business_id = $1", "p.lead is not null", `p.on_list = ${f.onList ? "true" : "false"}`];
  const add = (sql: string, value: unknown) => { params.push(value); where.push(sql.replace("?", `$${params.length}`)); };
  if (f.market) add("p.market = ?", f.market);
  if (f.minSell !== null) add("p.sell_rating >= ?", f.minSell);
  if (f.minProfit !== null) add("p.profit_rating >= ?", f.minProfit);
  if (f.sellIs !== null) add("p.sell_rating = ?", f.sellIs);
  if (f.profitIs !== null) add("p.profit_rating = ?", f.profitIs);
  if (f.council) add("p.council = ?", f.council);
  if (f.next) add("p.next_step = ?", f.next);
  // As the address key is made: lower case, letters and digits only. So "ab1 2cd", "AB12CD" and "example rd" all find it.
  if (f.q) add("replace(p.address_key, ' ', '') like ?", `%${f.q.toLowerCase().replace(/[^a-z0-9]+/g, "")}%`);
  if (f.decided) add(`coalesce(${LATEST_DECISION}, 'undecided') = ?`, f.decided);
  if (f.readyForLetter) { params.push(NOT_A_LETTER); where.push(`p.market = 'off' and ${readyForLetterSql(`$${params.length}`)}`); }
  return where.join(" and ");
}

export interface LeadRowView {
  id: string;
  address: string;
  postcode: string;
  market: "on" | "off";
  sellRating: number;
  profitRating: number;
  type: string | null;
  /** Square metres. */
  floorArea: number | null;
  /** The asking price (or the guide price at auction), for a house that is for sale, and which of the two it is. */
  price: number | null;
  priceKind: string | null;
  /** The lead's own figures, in whole pounds: the most to pay at the works its photos show; the least and the greatest of the most-to-pay figures by level of works; what it should fetch done up. null where the lead gives none. */
  mostToPay: number | null;
  mostToPayLow: number | null;
  mostToPayHigh: number | null;
  doneUpValue: number | null;
  next: string;
  rank: number;
  onList: boolean;
  /** true when the house also has a full costed sheet. */
  hasSheet: boolean;
  decision: "interested" | "pass" | null;
  /** What is in hand for it: drafts, things waiting for a yes, things approved and not yet gone. */
  open: { type: "email" | "letter"; kind: string | null; status: string }[];
}

export interface LeadCounts {
  /** Leads on the list. */
  total: number;
  /** Leads kept that are no longer on the list. */
  offList: number;
  markets: { on: number; off: number };
  cells: { market: "on" | "off"; sell: number; profit: number; n: number }[];
  next: { next: string; n: number }[];
  councils: { council: string; n: number }[];
  /** The newest version of the list, and whether it has been marked complete. */
  version: { label: string; complete: boolean; at: string } | null;
}

async function readPage(tx: Tx, businessId: string, f: LeadFilter, page: number, per: number, sort: LeadSort = "rank"): Promise<{ leads: LeadRowView[]; total: number }> {
  const params: unknown[] = [businessId];
  const where = filterSql(f, params);
  const total = Number((await tx.query(`select count(*)::int as n from properties p where ${where}`, params)).rows[0].n);
  const rows = (await tx.query(
    `select p.property_id, p.address, p.postcode, p.market, p.price, p.sell_rating, p.profit_rating, p.next_step, p.lead_rank, p.on_list, (p.sheet is not null) as has_sheet,
            p.most_to_pay, p.most_to_pay_low, p.most_to_pay_high, p.done_up_value,
            p.lead ->> 'type' as type, (p.lead ->> 'fa')::float as fa, p.lead ->> 'price_kind' as lead_price_kind, ${LATEST_DECISION} as decision
       from properties p where ${where} order by ${ORDER_BY[sort]} limit $${params.length + 1} offset $${params.length + 2}`, [...params, per, (page - 1) * per])).rows;
  const ids = rows.map((r) => r.property_id as string);
  const open = new Map<string, LeadRowView["open"]>();
  const add = (id: string, item: LeadRowView["open"][number]) => open.set(id, [...(open.get(id) ?? []), item]);
  const said = (status: string) => (status === "waiting" ? "waiting_for_you" : status);
  if (ids.length > 0) {
    const opened = ["draft", "scheduled", "waiting", "approved", "sending"];
    for (const m of (await tx.query("select property_id, kind, status from property_messages where property_id = any ($1::uuid[]) and status = any ($2::text[]) order by created_at", [ids, opened])).rows) add(m.property_id, { type: "email", kind: m.kind, status: said(m.status) });
    for (const l of (await tx.query("select property_id, status from property_letters where property_id = any ($1::uuid[]) and status = any ($2::text[]) order by created_at", [ids, opened])).rows) add(l.property_id, { type: "letter", kind: null, status: said(l.status) });
  }
  return {
    total,
    leads: rows.map((r): LeadRowView => ({
      id: r.property_id, address: r.address, postcode: r.postcode, market: r.market, sellRating: Number(r.sell_rating), profitRating: Number(r.profit_rating),
      type: r.type ?? null, floorArea: r.fa === null ? null : Number(r.fa), price: r.price === null ? null : Number(r.price), priceKind: r.price === null ? null : (r.lead_price_kind ?? "asking"),
      mostToPay: r.most_to_pay ?? null, mostToPayLow: r.most_to_pay_low ?? null, mostToPayHigh: r.most_to_pay_high ?? null, doneUpValue: r.done_up_value ?? null, next: r.next_step, rank: Number(r.lead_rank),
      onList: r.on_list === true, hasSheet: r.has_sheet === true, decision: r.decision ?? null, open: open.get(r.property_id) ?? [],
    })),
  };
}

async function readCounts(tx: Tx, businessId: string): Promise<LeadCounts> {
  const cells = (await tx.query(
    "select market, sell_rating, profit_rating, count(*)::int as n from properties p where p.business_id = $1 and p.lead is not null and p.on_list group by 1, 2, 3 order by 1 desc, 2 desc, 3 desc", [businessId])).rows
    .map((r) => ({ market: r.market as "on" | "off", sell: Number(r.sell_rating), profit: Number(r.profit_rating), n: Number(r.n) }));
  const next = (await tx.query("select next_step, count(*)::int as n from properties p where p.business_id = $1 and p.lead is not null and p.on_list group by 1", [businessId])).rows;
  const councils = (await tx.query("select council, count(*)::int as n from properties p where p.business_id = $1 and p.lead is not null and p.on_list and p.council is not null group by 1 order by 1", [businessId])).rows;
  const offList = Number((await tx.query("select count(*)::int as n from properties p where p.business_id = $1 and p.lead is not null and not p.on_list", [businessId])).rows[0].n);
  const version = (await tx.query("select version, completed_at, updated_at from property_lead_imports where business_id = $1 order by seq desc limit 1", [businessId])).rows[0];
  const of = (market: string) => cells.filter((c) => c.market === market).reduce((sum, c) => sum + c.n, 0);
  const byStep = new Map(next.map((r) => [r.next_step as string, Number(r.n)]));
  return {
    total: cells.reduce((sum, c) => sum + c.n, 0), offList, markets: { on: of("on"), off: of("off") }, cells,
    // In the order the steps are listed, most urgent first; a step no lead has is left out.
    next: NEXT_STEPS.filter((s) => byStep.has(s)).map((s) => ({ next: s, n: byStep.get(s) as number })),
    councils: councils.map((r) => ({ council: r.council as string, n: Number(r.n) })),
    version: version ? { label: version.version as string, complete: version.completed_at !== null, at: (version.updated_at as Date).toISOString() } : null,
  };
}

type Entered = { ok: true; floor: { businessId: string; slug: string }; actor: Member } | { ok: false; answer: { status: 404 } | { status: 403; reason: string } };

export function createLeads(deps: PropertyDeps, room: { enter: () => Promise<Entered>; onComplete: (businessId: string, added: number, version: string) => Promise<void> }) {
  const { db, tenantId } = deps;
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.tx(tenantId, fn);

  /** Import one call's worth of leads under a version, and mark the version complete if the call says so. The owner's job. */
  async function importLeads(body: unknown): Promise<Answer<{ imported: LeadImportCounts }>> {
    const e = await room.enter();
    if (!e.ok) return e.answer;
    if (!isOwner(e.actor)) return { status: 403, reason: "not_permitted" };
    const parsed = parseLeads(body);
    if (!parsed.ok) return { status: 422, reason: parsed.reason };
    const now = deps.clock();
    const done = await tx(async (t): Promise<Answer<{ imported: LeadImportCounts; added: number }>> => {
      const counts = await storeLeads(t, { tenantId, businessId: e.floor.businessId, version: parsed.version, leads: parsed.leads, now });
      if (parsed.leads.length > 0) await noteImport(t, { tenantId, businessId: e.floor.businessId, version: parsed.version, leads: parsed.leads.length, now });
      let dropped: number | null = null;
      let added = 0;
      if (parsed.complete) {
        const completed = await completeLeads(t, { businessId: e.floor.businessId, version: parsed.version, memberId: e.actor.memberId, now });
        // Nothing of this call is kept when its "complete" is refused: the transaction is undone by the throw below.
        if (!completed.ok) throw new Refused(completed.reason);
        dropped = completed.dropped;
        added = completed.added;
      }
      // Counts only: no address is ever in an event.
      if (parsed.leads.length > 0) await roomEvent(t, { tenantId, businessId: e.floor.businessId, reasonCode: "leads_imported", summary: `${counts.total} leads were imported`, now, payload: { ...counts } });
      if (parsed.complete) await roomEvent(t, { tenantId, businessId: e.floor.businessId, reasonCode: "leads_complete", summary: "A list of leads was marked complete", now, payload: { dropped } });
      return { status: 200, imported: { version: parsed.version, ...counts, complete: parsed.complete, dropped }, added };
    }).catch((err: unknown) => {
      if (err instanceof Refused) return { status: 409 as const, reason: err.reason };
      throw err;
    });
    if (done.status !== 200) return done;
    deps.changed();
    // One notice for the whole list, when it is complete, never one for each piece of it. A failure here is logged and that is all.
    if (parsed.complete) await room.onComplete(e.floor.businessId, done.added, parsed.version).catch((err: unknown) => console.error(`after the leads import: ${err instanceof Error ? err.name : "error"} (the leads themselves were stored)`));
    return { status: 200, imported: done.imported };
  }

  /** One page of leads in rank order, with the filters asked for. */
  async function list(query: Record<string, unknown>): Promise<Answer<{ leads: LeadRowView[]; total: number; page: number; per: number; pages: number }>> {
    const parsed = parseFilter(query, ["page", "per", "sort"]);
    if (!parsed.ok) return { status: 422, reason: parsed.reason };
    const whole = (key: string, fallback: number, max: number): number | null => {
      const v = query[key];
      if (v === undefined || v === null || v === "") return fallback;
      return /^\d{1,6}$/.test(String(v)) && Number(v) >= 1 && Number(v) <= max ? Number(v) : null;
    };
    const page = whole("page", 1, 100_000);
    const per = whole("per", DEFAULT_PAGE, MAX_PAGE);
    if (page === null) return { status: 422, reason: "page must be a whole number from 1" };
    if (per === null) return { status: 422, reason: `per must be a whole number from 1 to ${MAX_PAGE}` };
    const asked = query.sort === undefined || query.sort === null || query.sort === "" ? "rank" : String(query.sort);
    if (!(SORTS as readonly string[]).includes(asked)) return { status: 422, reason: "sort must be rank, room or value" };
    const sort = asked as LeadSort;
    const e = await room.enter();
    if (!e.ok) return e.answer;
    const read = await tx((t) => readPage(t, e.floor.businessId, parsed.filter, page, per, sort));
    return { status: 200, ...read, page, per, pages: Math.max(1, Math.ceil(read.total / per)) };
  }

  /** How many leads there are for each market, likely-to-sell rating and profit rating, and for each next step. */
  async function counts(): Promise<Answer<{ counts: LeadCounts }>> {
    const e = await room.enter();
    if (!e.ok) return e.answer;
    return { status: 200, counts: await tx((t) => readCounts(t, e.floor.businessId)) };
  }

  return { importLeads, list, counts };
}

/** A refusal raised inside a transaction, so that nothing of the call is kept. */
class Refused extends Error {
  constructor(readonly reason: string) { super(reason); }
}
