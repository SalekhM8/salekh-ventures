import { isUuid, type Tx } from "../control/db.js";
import type { Member } from "../control/members.js";
import { mayApprove, roomEvent, type Answer, type PropertyDeps } from "./common.js";
import type { Lead } from "./leads.js";

/**
 * The sourcing desk: the houses for sale that are worth a person's time, each with everything its list carries,
 * so that one screen can show the evidence beside the figures and the person can say what they saw and decide.
 *
 *   - the desk's list     every house for sale on the list whose profit rating is 3 or more, and any house the
 *                         person has graded or marked as interested, whatever its rating. Best first. Read only.
 *                         Also (10 Dec 2026) every auction lot put back after it did not sell (its lead carries `unsold`),
 *                         and each house rated 1 only because it needs up to 15% off (the offer list)
 *   - a grade             the level of works a person says the house needs: light, full or heavy. One a house,
 *                         changed in place, taken back with "none". It moves nothing by itself: the sheet's figures
 *                         are simply read at that level
 *
 *   - quick checks        the few things a person can check on the listing or the legal pack in a minute, as tap
 *                         answers (still available, flags on the page, the house number, the floor area, the lease,
 *                         the tenure, how it is built, an engineer's report, extra buyer's fees). One set a house,
 *                         each answer changed in place or taken back. "Already done up" is the one answer about the works
 *                         that is not a grade: it and a grade take each other's place
 *   - the read-back       every answer, grade and note on the desk, for the list's maker to fold in
 *
 * Grades and checks are the decision-maker's own call, like Interested and Pass: whoever may approve gives them.
 * Nothing here is about a person, and no address is ever in an event.
 */

export const GRADES = ["light", "full", "heavy"] as const;
export type Grade = (typeof GRADES)[number];
export const DESK_SHOWN = 600;
export const DESK_MIN_PROFIT = 3;
/** A house rated 2 for profit is on the desk when a quick look could lift it: its reason says one of these. */
export const LIFTABLE = "no house number|different size|no energy certificate";
/**
 * The offer list (10 Dec 2026): a house for sale rated 1 only because the asking price is a little high. Its reason is the list's own
 * "Needs about N% off at a full refurbishment." (or "Photos read: it needs about N% off the asking price."), N at most 15.
 */
export const OFFER_BASIS = "^(Needs about|Photos read: it needs about) ([0-9]|1[0-5])% off";

/** The quick checks: each answer's key and what it may be. Kept in step with the Desk's questions. */
const CHOICES = {
  status: ["yes", "under_offer", "gone"],
  works: ["done_up"],
  tenure: ["freehold", "leasehold"],
  build: ["brick", "non_standard", "cant_tell"],
  structural: ["not_yet", "minor", "serious"],
  /** An unsold lot (10 Dec 2026): an offer has gone in, or it was passed on. */
  offer: ["offered", "passed"],
} as const;
export const FLAGS = ["tenant", "cracks", "non_standard", "flat_roof", "none"] as const;
const AMOUNTS = { m2: { min: 10, max: 2000, whole: false }, lease: { min: 0, max: 999, whole: true }, premium: { min: 0, max: 1_000_000, whole: true } } as const;
export const CHECK_KEYS = [...Object.keys(CHOICES), "flags", "number", ...Object.keys(AMOUNTS)] as const;
export type CheckAnswers = Record<string, string | number | string[]>;
export interface ChecksView { answers: CheckAnswers; at: string }

export interface GradeView { level: Grade; at: string }
export interface DeskHouse {
  id: string;
  address: string;
  postcode: string;
  listingUrl: string | null;
  lead: Lead;
  decision: "interested" | "pass" | null;
  /** Why it was passed on, in the person's own words. */
  passReason: string | null;
  grade: Grade | null;
  /** true when the person has a note on it. The note itself is on the house's own sheet. */
  hasNote: boolean;
  /** The quick checks answered on it, or null. */
  checks: ChecksView | null;
}

/** One answer checked against its key's list. A string: why it is refused. */
function checkOne(key: string, value: unknown): string | number | string[] | { refused: string } {
  if (key in CHOICES) {
    const allowed = CHOICES[key as keyof typeof CHOICES] as readonly string[];
    return typeof value === "string" && allowed.includes(value) ? value : { refused: `${key} must be ${allowed.join(", ")}` };
  }
  if (key === "flags") {
    if (!Array.isArray(value) || value.length === 0 || value.length > FLAGS.length || new Set(value).size !== value.length || !value.every((f) => (FLAGS as readonly unknown[]).includes(f))) return { refused: `flags must be some of ${FLAGS.join(", ")}` };
    if (value.includes("none") && value.length > 1) return { refused: "flags: none stands alone" };
    return value as string[];
  }
  if (key === "number") {
    return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 20 && !/[\u0000-\u001f<>]/.test(value) ? value.trim() : { refused: "number must be the house's number or name, up to 20 characters" };
  }
  const range = AMOUNTS[key as keyof typeof AMOUNTS];
  if (typeof value !== "number" || !Number.isFinite(value) || value < range.min || value > range.max || (range.whole && !Number.isInteger(value))) return { refused: `${key} must be ${range.whole ? "a whole number" : "a number"} from ${range.min} to ${range.max}` };
  return range.whole ? value : Math.round(value * 10) / 10;
}

/** A slug of a lead's address, as the list's own quick-checks page names a house. */
export const slugOf = (a: string) => a.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 120);

export interface ExportedHouse {
  id: string;
  /** The lead's own address line, as the list's maker wrote it, and its slug. */
  a: string | null;
  slug: string | null;
  address: string;
  postcode: string;
  market: string | null;
  profitRating: number | null;
  /** The quick checks, with `works` the grade (light, full, heavy) or done_up. */
  answers: CheckAnswers;
  note: string | null;
  at: string;
}

type Entered = { ok: true; floor: { businessId: string; slug: string }; actor: Member } | { ok: false; answer: { status: 404 } | { status: 403; reason: string } };

export async function gradeOf(tx: Tx, propertyId: string): Promise<GradeView | null> {
  const row = (await tx.query("select level, updated_at from property_grades where property_id = $1", [propertyId])).rows[0];
  return row ? { level: row.level as Grade, at: (row.updated_at as Date).toISOString() } : null;
}

export async function checksOf(tx: Tx, propertyId: string): Promise<ChecksView | null> {
  const row = (await tx.query("select answers, updated_at from property_checks where property_id = $1", [propertyId])).rows[0];
  return row ? { answers: row.answers as CheckAnswers, at: (row.updated_at as Date).toISOString() } : null;
}

export function createDesk(deps: PropertyDeps, room: { enter: () => Promise<Entered> }) {
  const { db, tenantId } = deps;
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.tx(tenantId, fn);
  const NOT_PERMITTED = { status: 403 as const, reason: "not_permitted" };

  /** The desk's list. `total` is how many belong on it; `houses` is the best of them, up to DESK_SHOWN. */
  async function list(): Promise<Answer<{ houses: DeskHouse[]; total: number; shown: number }>> {
    const e = await room.enter();
    if (!e.ok) return e.answer;
    return tx(async (t) => {
      const rows = (await t.query(
        `select p.property_id, p.address, p.postcode, p.listing_url, p.lead, g.level as grade, (n.note is not null and n.note <> '') as has_note, d.decision, d.reason,
                c.answers, c.updated_at as checked_at, count(*) over () as total
           from properties p
           left join property_grades g on g.tenant_id = p.tenant_id and g.property_id = p.property_id
           left join property_checks c on c.tenant_id = p.tenant_id and c.property_id = p.property_id
           left join property_notes n on n.tenant_id = p.tenant_id and n.property_id = p.property_id
           left join lateral (select decision, reason from property_decisions x where x.property_id = p.property_id order by x.created_at desc, x.property_decision_id desc limit 1) d on true
          where p.business_id = $1 and p.lead is not null and p.on_list and p.market = 'on'
            and (p.profit_rating >= $2 or g.level is not null or d.decision = 'interested' or c.property_id is not null
                 or (p.profit_rating = $2 - 1 and p.lead ->> 'profit_basis' ~ $4)
                 or p.lead ? 'unsold' or (p.profit_rating = 1 and p.lead ->> 'profit_basis' ~ $5))
          order by p.lead_rank, p.address_key limit $3`, [e.floor.businessId, DESK_MIN_PROFIT, DESK_SHOWN, LIFTABLE, OFFER_BASIS])).rows;
      const houses = rows.map((r): DeskHouse => ({
        id: r.property_id, address: r.address, postcode: r.postcode, listingUrl: r.listing_url ?? null, lead: r.lead as Lead,
        decision: r.decision ?? null, passReason: r.decision === "pass" ? (r.reason ?? null) : null, grade: (r.grade as Grade | null) ?? null, hasNote: r.has_note === true,
        checks: r.answers ? { answers: r.answers as CheckAnswers, at: (r.checked_at as Date).toISOString() } : null,
      }));
      return { status: 200 as const, houses, total: rows.length > 0 ? Number(rows[0].total) : 0, shown: houses.length };
    });
  }

  /** Say which level of works a house needs, or take that back with "none". The decision-maker's own call. */
  async function saveGrade(propertyId: string, body: unknown): Promise<Answer<{ grade: GradeView | null }>> {
    if (typeof body !== "object" || body === null || Array.isArray(body)) return { status: 422, reason: "a grade is its level and nothing else" };
    const extra = Object.keys(body).filter((k) => k !== "level");
    if (extra.length > 0) return { status: 422, reason: `a grade is its level and nothing else: ${extra.slice(0, 3).join(", ")}` };
    const level = (body as { level?: unknown }).level;
    if (level !== "none" && !(GRADES as readonly unknown[]).includes(level)) return { status: 422, reason: "level must be light, full, heavy or none" };
    if (!isUuid(propertyId)) return { status: 404 };
    const e = await room.enter();
    if (!e.ok) return e.answer;
    if (!mayApprove(e.actor)) return NOT_PERMITTED;
    const now = deps.clock();
    const done = await tx(async (t): Promise<Answer<{ grade: GradeView | null }>> => {
      const house = (await t.query("select 1 from properties where property_id = $1 and business_id = $2 for update", [propertyId, e.floor.businessId])).rows[0];
      if (!house) return { status: 404 };
      if (level === "none") {
        await t.query("delete from property_grades where tenant_id = $1 and property_id = $2", [tenantId, propertyId]);
        await roomEvent(t, { tenantId, businessId: e.floor.businessId, now, reasonCode: "grade_taken_back", summary: "A grade of works on a house was taken back" });
        return { status: 200, grade: null };
      }
      await t.query(
        `insert into property_grades (tenant_id, business_id, property_id, level, graded_by, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $6)
         on conflict (tenant_id, property_id) do update set level = excluded.level, graded_by = excluded.graded_by, updated_at = excluded.updated_at`,
        [tenantId, e.floor.businessId, propertyId, level, e.actor.memberId, now]);
      // A level of works takes the place of "already done up".
      await t.query("update property_checks set answers = answers - 'works', answered_by = $3, updated_at = $4 where tenant_id = $1 and property_id = $2 and answers ? 'works'", [tenantId, propertyId, e.actor.memberId, now]);
      await t.query("delete from property_checks where tenant_id = $1 and property_id = $2 and answers = '{}'::jsonb", [tenantId, propertyId]);
      await roomEvent(t, { tenantId, businessId: e.floor.businessId, now, reasonCode: "grade_saved", summary: "A grade of works on a house was saved" });
      return { status: 200, grade: { level: level as Grade, at: now.toISOString() } };
    });
    if (done.status === 200) deps.changed();
    return done;
  }

  /**
   * Answer quick checks on a house: `{ key: answer }` for any of them, `null` taking one back. The answers given are
   * kept with those already there. The decision-maker's own call, like a grade.
   */
  async function saveChecks(propertyId: string, body: unknown): Promise<Answer<{ checks: ChecksView | null }>> {
    if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).length === 0) return { status: 422, reason: "quick checks are their answers, by name" };
    const extra = Object.keys(body).filter((k) => !(CHECK_KEYS as readonly string[]).includes(k));
    if (extra.length > 0) return { status: 422, reason: `not a quick check: ${extra.slice(0, 3).join(", ")}` };
    const set: CheckAnswers = {};
    const removed: string[] = [];
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (value === null) { removed.push(key); continue; }
      const one = checkOne(key, value);
      if (typeof one === "object" && !Array.isArray(one)) return { status: 422, reason: one.refused };
      set[key] = one;
    }
    if (!isUuid(propertyId)) return { status: 404 };
    const e = await room.enter();
    if (!e.ok) return e.answer;
    if (!mayApprove(e.actor)) return NOT_PERMITTED;
    const now = deps.clock();
    const done = await tx(async (t): Promise<Answer<{ checks: ChecksView | null }>> => {
      const house = (await t.query("select 1 from properties where property_id = $1 and business_id = $2 for update", [propertyId, e.floor.businessId])).rows[0];
      if (!house) return { status: 404 };
      const before = (await checksOf(t, propertyId))?.answers ?? {};
      const answers: CheckAnswers = { ...before, ...set };
      for (const key of removed) delete answers[key];
      // "Already done up" takes the place of a level of works.
      if (set.works === "done_up") await t.query("delete from property_grades where tenant_id = $1 and property_id = $2", [tenantId, propertyId]);
      if (Object.keys(answers).length === 0) {
        await t.query("delete from property_checks where tenant_id = $1 and property_id = $2", [tenantId, propertyId]);
        await roomEvent(t, { tenantId, businessId: e.floor.businessId, now, reasonCode: "checks_taken_back", summary: "The quick checks on a house were taken back" });
        return { status: 200, checks: null };
      }
      await t.query(
        `insert into property_checks (tenant_id, business_id, property_id, answers, answered_by, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $6)
         on conflict (tenant_id, property_id) do update set answers = excluded.answers, answered_by = excluded.answered_by, updated_at = excluded.updated_at`,
        [tenantId, e.floor.businessId, propertyId, JSON.stringify(answers), e.actor.memberId, now]);
      await roomEvent(t, { tenantId, businessId: e.floor.businessId, now, reasonCode: "checks_saved", summary: "Quick checks on a house were saved" });
      return { status: 200, checks: { answers, at: now.toISOString() } };
    });
    if (done.status === 200) deps.changed();
    return done;
  }

  /**
   * The read-back: every house with quick checks, a grade or a note, with all three. For the list's maker to fold in
   * (npm run export-checks). Read by anyone who may read the room.
   */
  async function exportChecks(): Promise<Answer<{ houses: ExportedHouse[] }>> {
    const e = await room.enter();
    if (!e.ok) return e.answer;
    return tx(async (t) => {
      const rows = (await t.query(
        `select p.property_id, p.address, p.postcode, p.lead ->> 'a' as a, p.market, p.profit_rating, c.answers, c.updated_at as checked_at, g.level, g.updated_at as graded_at, n.note, n.updated_at as noted_at
           from properties p
           left join property_checks c on c.tenant_id = p.tenant_id and c.property_id = p.property_id
           left join property_grades g on g.tenant_id = p.tenant_id and g.property_id = p.property_id
           left join property_notes n on n.tenant_id = p.tenant_id and n.property_id = p.property_id and n.note <> ''
          where p.business_id = $1 and (c.property_id is not null or g.property_id is not null or n.property_id is not null)
          order by p.lead_rank nulls last, p.address_key`, [e.floor.businessId])).rows;
      const houses = rows.map((r): ExportedHouse => {
        const answers: CheckAnswers = { ...((r.answers as CheckAnswers | null) ?? {}) };
        if (r.level) answers.works = r.level as string;
        const times = [r.checked_at, r.graded_at, r.noted_at].filter((d): d is Date => d instanceof Date).map((d) => d.getTime());
        return {
          id: r.property_id, a: r.a ?? null, slug: r.a ? slugOf(r.a) : null, address: r.address, postcode: r.postcode, market: r.market ?? null,
          profitRating: r.profit_rating === null ? null : Number(r.profit_rating), answers, note: r.note ?? null, at: new Date(Math.max(...times)).toISOString(),
        };
      });
      return { status: 200 as const, houses };
    });
  }

  return { list, saveGrade, saveChecks, exportChecks };
}
