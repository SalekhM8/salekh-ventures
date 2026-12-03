import { randomUUID } from "node:crypto";
import { isUniqueViolation, isUuid, type Tx } from "../control/db.js";
import { DAY_MS, latestDecision, mayPrepare, roomEvent, type Answer, type PropertyDeps, type Row } from "./common.js";

/**
 * Viewings: a record of each viewing of a house on the client's list. "Viewings booked" is the number the room is
 * measured by, so it is written down by a person when it happens and never worked out from anything else.
 *
 *   - a record only        nothing is sent because of one, so there is no approval, no rung and no cap, and it is
 *                          exactly the same in dry run and live
 *   - no personal data     when, how it came about, and where it stands. No name, telephone number, email address
 *                          or note: there is no column for one and a request that carries one is refused. The owner
 *                          of a house that is not on the market is a private individual
 *   - who may              the client, and the owner on the client's behalf (as for typing in an agent's details).
 *                          A viewer only reads
 *   - booked, then final   booked becomes done or cancelled, once. Neither is changed afterwards
 *   - a house passed on    gets no new viewing. One already booked stays as it is until a person cancels it
 *   - events               a fixed line and no payload: never which house or when
 */

export const VIEWING_HOWS = ["agent", "open", "owner"] as const;
export type ViewingHow = (typeof VIEWING_HOWS)[number];
export type ViewingStatus = "booked" | "done" | "cancelled";

/** How far back a viewing may be recorded, and how far ahead. */
export const VIEWING_PAST_DAYS = 30;
export const VIEWING_AHEAD_MONTHS = 12;

export interface ViewingView {
  id: string;
  propertyId: string;
  /** When the viewing is, to the minute. */
  at: string;
  /** "agent": the estate agent confirmed it. "open": an open viewing. "owner": the owner agreed to it. */
  how: ViewingHow;
  status: ViewingStatus;
  recordedAt: string;
  /** When it was marked done or cancelled. null while it is booked. */
  closedAt: string | null;
}

export const viewViewing = (row: Row): ViewingView => ({
  id: row.property_viewing_id, propertyId: row.property_id, at: (row.viewing_at as Date).toISOString(), how: row.how, status: row.status,
  recordedAt: (row.created_at as Date).toISOString(), closedAt: row.closed_at ? (row.closed_at as Date).toISOString() : null,
});

const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * One moment in time, as text that says its own time zone: "2026-12-05T10:30:00Z" or "2026-12-05T10:30+00:00".
 * A day that does not exist (31 February) or a time that is not one (25:00) is not a moment. Kept to the minute.
 */
export function parseInstant(value: unknown): Date | null {
  const m = typeof value === "string" ? INSTANT.exec(value) : null;
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map((part) => Number(part ?? 0)) as [number, number, number, number, number, number];
  const wall = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (hour > 23 || minute > 59 || second > 59 || wall.getUTCFullYear() !== year || wall.getUTCMonth() !== month - 1 || wall.getUTCDate() !== day) return null;
  const at = new Date(value as string);
  if (Number.isNaN(at.getTime())) return null;
  at.setUTCSeconds(0, 0);
  return at;
}

/** Why a viewing cannot be at that time, or null when it can: not more than 30 days ago, not more than 12 months ahead. */
export function viewingTimeProblem(at: Date, now: Date): string | null {
  const latest = new Date(now);
  latest.setUTCMonth(latest.getUTCMonth() + VIEWING_AHEAD_MONTHS);
  if (at.getTime() < now.getTime() - VIEWING_PAST_DAYS * DAY_MS) return `a viewing cannot be recorded more than ${VIEWING_PAST_DAYS} days after it`;
  if (at.getTime() > latest.getTime()) return `a viewing cannot be more than ${VIEWING_AHEAD_MONTHS} months ahead`;
  return null;
}

/** Every viewing of the room's houses, by house, each house's in the order they happen. */
export async function viewingsByHouse(tx: Tx, businessId: string): Promise<Map<string, ViewingView[]>> {
  const map = new Map<string, ViewingView[]>();
  const rows = (await tx.query("select * from property_viewings where business_id = $1 order by viewing_at, property_viewing_id limit 5000", [businessId])).rows;
  for (const r of rows) map.set(r.property_id, [...(map.get(r.property_id) ?? []), viewViewing(r)]);
  return map;
}

const onlyKeys = (body: unknown, allowed: string[]): { ok: true; b: Record<string, unknown> } | { ok: false; extra: string[] } => {
  const b = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const extra = Object.keys(b).filter((k) => !allowed.includes(k));
  return extra.length > 0 ? { ok: false, extra } : { ok: true, b };
};

const EVENT: Record<ViewingStatus, [string, string]> = {
  booked: ["viewing_booked", "A viewing was recorded for a house"],
  done: ["viewing_done", "A viewing was marked as done"],
  cancelled: ["viewing_cancelled", "A viewing was cancelled"],
};

export function createViewings(deps: PropertyDeps) {
  const { db, tenantId } = deps;
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.tx(tenantId, fn);

  /** Record a viewing of a house: when, and how it came about. Nothing is sent. */
  async function record(propertyId: string, body: unknown): Promise<Answer<{ viewing: ViewingView }>> {
    const given = onlyKeys(body, ["at", "how"]);
    if (!given.ok) return { status: 422, reason: `a viewing takes when it is and how it came about, and nothing else: ${given.extra.slice(0, 3).join(", ")}` };
    const how = given.b.how;
    if (typeof how !== "string" || !(VIEWING_HOWS as readonly string[]).includes(how)) return { status: 422, reason: "how must be agent, open or owner" };
    const at = parseInstant(given.b.at);
    if (!at) return { status: 422, reason: "at must be a date and time with its time zone, like 2026-12-05T10:30:00Z" };
    if (!isUuid(propertyId)) return { status: 404 };
    const actor = await deps.actor();
    if (!mayPrepare(actor)) return { status: 403, reason: "not_permitted" };
    const now = deps.clock();
    const problem = viewingTimeProblem(at, now);
    if (problem) return { status: 422, reason: problem };
    try {
      const made = await tx(async (t): Promise<Answer<{ viewing: ViewingView }>> => {
        const house = (await t.query("select business_id from properties where property_id = $1 for update", [propertyId])).rows[0];
        if (!house) return { status: 404 };
        if ((await latestDecision(t, propertyId))?.decision === "pass") return { status: 409, reason: "house_passed" };
        const row = (await t.query(
          `insert into property_viewings (property_viewing_id, tenant_id, business_id, property_id, viewing_at, how, recorded_by, created_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
          [randomUUID(), tenantId, house.business_id, propertyId, at, how, actor.memberId, now])).rows[0];
        // A fixed line and no payload: which house, and when, are never in an event.
        await roomEvent(t, { tenantId, businessId: house.business_id, now, reasonCode: EVENT.booked[0], summary: EVENT.booked[1] });
        return { status: 200, viewing: viewViewing(row) };
      });
      deps.changed();
      return made;
    } catch (err) {
      // The same house at the same minute is one viewing, however many times it is typed.
      if (isUniqueViolation(err)) return { status: 409, reason: "already_recorded" };
      throw err;
    }
  }

  /** Say where a booked viewing ended up: done, or cancelled. Once: neither is changed afterwards. */
  async function setStatus(id: string, body: unknown): Promise<Answer<{ viewing: ViewingView }>> {
    const given = onlyKeys(body, ["status"]);
    if (!given.ok) return { status: 422, reason: `a viewing's status is all that can be changed: ${given.extra.slice(0, 3).join(", ")}` };
    const status = given.b.status;
    if (status !== "done" && status !== "cancelled") return { status: 422, reason: "status must be done or cancelled" };
    if (!isUuid(id)) return { status: 404 };
    const actor = await deps.actor();
    if (!mayPrepare(actor)) return { status: 403, reason: "not_permitted" };
    const now = deps.clock();
    const done = await tx(async (t): Promise<Answer<{ viewing: ViewingView }>> => {
      const row = (await t.query("select status, business_id from property_viewings where property_viewing_id = $1 for update", [id])).rows[0];
      if (!row) return { status: 404 };
      if (row.status !== "booked") return { status: 409, reason: row.status === "done" ? "already_done" : "already_cancelled" };
      const changed = (await t.query(
        "update property_viewings set status = $2, closed_by = $3, closed_at = $4 where property_viewing_id = $1 and status = 'booked' returning *", [id, status, actor.memberId, now])).rows[0];
      await roomEvent(t, { tenantId, businessId: row.business_id, now, reasonCode: EVENT[status][0], summary: EVENT[status][1] });
      return { status: 200, viewing: viewViewing(changed) };
    });
    deps.changed();
    return done;
  }

  return { record, setStatus };
}
