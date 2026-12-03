import { randomUUID } from "node:crypto";
import { isUuid, type Tx } from "../control/db.js";
import type { Member } from "../control/members.js";
import { API_STATUS, mayPrepare, roomEvent, type Answer, type PropertyDeps, type Row, type Status } from "./common.js";
import { parseInstant } from "./viewings.js";

/**
 * The Inbox: one conversation for each house the client has written about or heard back on, the replies the client
 * writes down, and the client's own note on a house.
 *
 *   - a reply is written down by a person   The runner reads no mailbox, and most owners ring. So the client (or the
 *                                           owner of the house, for them) records what came back: when, how, from
 *                                           whom, and what was said. `source` is "recorded". A reader of the
 *                                           client's mailbox would one day write the same row with "inbound":
 *                                           nothing here does that, and nothing here sends anything
 *   - personal data, kept narrow            what was said may be about the owner of a house. It is the client's own
 *                                           record. There is no field for a name, a telephone number or an email
 *                                           address. The words are answered by the inbox and by that house's own
 *                                           sheet and by nothing else: never an event, never the weekly summary
 *   - a mistake can be put right            the member who wrote a reply down, or the client, may correct it or take
 *                                           it away. Taken away, its words are blanked and the row is kept
 *   - "needs your reply"                    a reply that has not been dealt with and that nothing has answered: no
 *                                           email or letter drafted since, no viewing recorded since, the house not
 *                                           passed on since
 *   - a note                                one per house, the client's, changed in place
 */

export const REPLY_HOWS = ["phone", "email", "post", "in_person", "text"] as const;
export const REPLY_FROMS = ["owner", "agent"] as const;
export const MAX_SAID = 2000;
export const MAX_NOTE = 4000;
/** How far back a reply may be dated. It cannot be dated ahead of the clock (ten minutes are allowed for clocks that differ). */
export const REPLY_PAST_MONTHS = 12;
const AHEAD_MS = 10 * 60 * 1000;
/** How many conversations the inbox names. The counts beside them are of all of them. */
export const INBOX_SHOWN = 200;

export interface ReplyView {
  id: string;
  propertyId: string;
  /** When it was received, to the minute. */
  at: string;
  how: (typeof REPLY_HOWS)[number];
  from: (typeof REPLY_FROMS)[number];
  said: string;
  /** "recorded": a person wrote it down. "inbound": read from the client's mailbox (not built). */
  source: "recorded" | "inbound";
  recordedAt: string;
  dealtAt: string | null;
  /** Whether whoever is asking may correct it or take it away. */
  mayChange: boolean;
}
export interface NoteView { text: string; savedAt: string }

/** The member who wrote a reply down may change it, and so may the client, whoever wrote it down. */
const mayChange = (row: Row, actor: Member | null): boolean => {
  if (row.source !== "recorded" || actor === null || !actor.active) return false;
  return actor.mayApprove || (actor.role === "owner" && row.recorded_by === actor.memberId);
};
const viewReply = (row: Row, actor: Member | null): ReplyView => ({
  id: row.property_reply_id, propertyId: row.property_id, at: (row.received_at as Date).toISOString(), how: row.how, from: row.from_whom, said: row.said, source: row.source,
  recordedAt: (row.created_at as Date).toISOString(), dealtAt: row.dealt_at ? (row.dealt_at as Date).toISOString() : null, mayChange: mayChange(row, actor),
});

/** Where a reply stands in time, as SQL over `property_replies`: when it came, or (written down within the minute it came) when it was written down. */
const REPLY_AT = "case when created_at >= received_at and created_at < received_at + interval '1 minute' then created_at else received_at end";

/** Something done about the house since reply `r` came: made after it was written down, or more than a minute after it was received. */
const since = (alias: string) => `(${alias}.created_at > r.created_at or ${alias}.created_at >= r.received_at + interval '1 minute')`;
/** Whether a house has a reply that still asks for an answer, as SQL over `p`. */
export const NEEDS_REPLY_SQL = `exists (
  select 1 from property_replies r
   where r.property_id = p.property_id and r.removed_at is null and r.dealt_at is null
     and not exists (select 1 from property_messages m where m.property_id = r.property_id and m.status <> 'not_sent' and ${since("m")})
     and not exists (select 1 from property_letters l where l.property_id = r.property_id and l.status <> 'not_sent' and ${since("l")})
     and not exists (select 1 from property_viewings v where v.property_id = r.property_id and v.status <> 'cancelled' and ${since("v")})
     and not exists (select 1 from property_decisions d where d.property_id = r.property_id and d.decision = 'pass' and ${since("d")}))`;

/** The replies of one house that have not been taken away, in the order they came. */
export async function repliesOf(tx: Tx, propertyId: string, actor: Member | null): Promise<ReplyView[]> {
  return (await tx.query("select * from property_replies where property_id = $1 and removed_at is null order by received_at, created_at, property_reply_id limit 500", [propertyId])).rows.map((r) => viewReply(r, actor));
}
export async function noteOf(tx: Tx, propertyId: string): Promise<NoteView | null> {
  const row = (await tx.query("select note, updated_at from property_notes where property_id = $1", [propertyId])).rows[0];
  return row && row.note !== "" ? { text: row.note, savedAt: (row.updated_at as Date).toISOString() } : null;
}
export async function needsReply(tx: Tx, propertyId: string): Promise<boolean> {
  return (await tx.query(`select ${NEEDS_REPLY_SQL} as needs from properties p where p.property_id = $1`, [propertyId])).rows[0]?.needs === true;
}

export interface Conversation {
  id: string;
  address: string;
  postcode: string;
  market: "on" | "off";
  priceKind: string | null;
  needsReply: boolean;
  /** When the newest thing in it happened. */
  at: string;
  emails: number;
  letters: number;
  replies: number;
  /** The newest thing in it. `text`: a reply's own words (the first of them), or an email's subject; null for a letter. */
  last: { type: "email" | "letter" | "reply"; kind: string | null; status: string | null; how: string | null; from: string | null; text: string | null };
}
export interface InboxView { conversations: Conversation[]; total: number; needsReply: number; shown: number }

export async function readInbox(tx: Tx, businessId: string, shown = INBOX_SHOWN): Promise<InboxView> {
  const rows = (await tx.query(
    `with parts as (
       select property_id, max(created_at) as at from property_messages where business_id = $1 and status <> 'not_sent' group by property_id
       union all select property_id, max(created_at) from property_letters where business_id = $1 and status <> 'not_sent' group by property_id
       union all select property_id, max(${REPLY_AT}) from property_replies where business_id = $1 and removed_at is null group by property_id),
     talk as (select property_id, max(at) as at from parts group by property_id),
     seen as (
       select p.property_id, p.address, p.postcode, p.market, p.address_key, talk.at, ${NEEDS_REPLY_SQL} as needs,
              case when p.market = 'on' then coalesce(p.lead ->> 'price_kind', p.price_kind) end as price_kind
         from talk join properties p on p.property_id = talk.property_id and p.business_id = $1)
     select *, count(*) over ()::int as total, (count(*) filter (where needs) over ())::int as asking from seen order by needs desc, at desc, address_key limit $2`, [businessId, shown])).rows;
  const ids = rows.map((r) => r.property_id as string);
  type Item = Conversation["last"] & { at: Date };
  const items = new Map<string, Item[]>();
  const add = (id: string, item: Item) => items.set(id, [...(items.get(id) ?? []), item]);
  if (ids.length > 0) {
    for (const m of (await tx.query("select property_id, kind, status, subject, created_at from property_messages where property_id = any ($1::uuid[]) and status <> 'not_sent'", [ids])).rows) {
      add(m.property_id, { type: "email", kind: m.kind, status: API_STATUS[m.status as Status] ?? m.status, how: null, from: null, text: m.subject, at: m.created_at });
    }
    for (const l of (await tx.query("select property_id, status, created_at from property_letters where property_id = any ($1::uuid[]) and status <> 'not_sent'", [ids])).rows) {
      add(l.property_id, { type: "letter", kind: null, status: API_STATUS[l.status as Status] ?? l.status, how: null, from: null, text: null, at: l.created_at });
    }
    for (const r of (await tx.query(`select property_id, how, from_whom, left(said, 160) as said, ${REPLY_AT} as received_at from property_replies where property_id = any ($1::uuid[]) and removed_at is null`, [ids])).rows) {
      add(r.property_id, { type: "reply", kind: null, status: null, how: r.how, from: r.from_whom, text: r.said, at: r.received_at });
    }
  }
  return {
    shown, total: Number(rows[0]?.total ?? 0), needsReply: Number(rows[0]?.asking ?? 0),
    conversations: rows.map((r): Conversation => {
      const mine = (items.get(r.property_id) ?? []).sort((x, y) => x.at.getTime() - y.at.getTime());
      const { at: _at, ...last } = mine.at(-1) as Item;
      return {
        id: r.property_id, address: r.address, postcode: r.postcode, market: r.market, priceKind: r.price_kind ?? null, needsReply: r.needs === true, at: (r.at as Date).toISOString(),
        emails: mine.filter((i) => i.type === "email").length, letters: mine.filter((i) => i.type === "letter").length, replies: mine.filter((i) => i.type === "reply").length, last,
      };
    }),
  };
}

const onlyKeys = (body: unknown, allowed: string[]): { ok: true; b: Record<string, unknown> } | { ok: false; extra: string[] } => {
  const b = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const extra = Object.keys(b).filter((k) => !allowed.includes(k));
  return extra.length > 0 ? { ok: false, extra } : { ok: true, b };
};

type Fields = { at?: Date; how?: string; from?: string; said?: string };
/** A reply's fields as a person gives them. `whole`: every one is needed (a new reply); otherwise any of them (a correction). */
function parseReply(body: unknown, whole: boolean, now: Date): { ok: true; fields: Fields } | { ok: false; reason: string } {
  const given = onlyKeys(body, ["at", "how", "from", "said"]);
  if (!given.ok) return { ok: false, reason: `a reply takes when it came, how, from whom and what was said, and nothing else: ${given.extra.slice(0, 3).join(", ")}` };
  const { at, how, from, said } = given.b;
  const fields: Fields = {};
  if (at !== undefined || whole) {
    const when = parseInstant(at);
    if (!when) return { ok: false, reason: "at must be a date and time with its time zone, like 2026-12-05T10:30:00Z" };
    const earliest = new Date(now);
    earliest.setUTCMonth(earliest.getUTCMonth() - REPLY_PAST_MONTHS);
    if (when.getTime() > now.getTime() + AHEAD_MS) return { ok: false, reason: "a reply cannot be dated ahead of now" };
    if (when.getTime() < earliest.getTime()) return { ok: false, reason: `a reply cannot be dated more than ${REPLY_PAST_MONTHS} months ago` };
    fields.at = when;
  }
  if (how !== undefined || whole) {
    if (typeof how !== "string" || !(REPLY_HOWS as readonly string[]).includes(how)) return { ok: false, reason: "how must be phone, email, post, in_person or text" };
    fields.how = how;
  }
  if (from !== undefined || whole) {
    if (typeof from !== "string" || !(REPLY_FROMS as readonly string[]).includes(from)) return { ok: false, reason: "from must be owner or agent" };
    fields.from = from;
  }
  if (said !== undefined || whole) {
    if (typeof said !== "string" || !said.trim()) return { ok: false, reason: "said must be what was said, as text" };
    if (said.trim().length > MAX_SAID) return { ok: false, reason: `said must be at most ${MAX_SAID} characters` };
    fields.said = said.trim();
  }
  if (!whole && Object.keys(fields).length === 0) return { ok: false, reason: "say what to correct: at, how, from or said" };
  return { ok: true, fields };
}

type Entered = { ok: true; floor: { businessId: string; slug: string }; actor: Member } | { ok: false; answer: { status: 404 } | { status: 403; reason: string } };

export function createInbox(deps: PropertyDeps, room: { enter: () => Promise<Entered> }) {
  const { db, tenantId } = deps;
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.tx(tenantId, fn);
  const NOT_PERMITTED = { status: 403 as const, reason: "not_permitted" };

  /** Every conversation, those that need a reply first and then the newest. Read by the client, the owner and a viewer. */
  async function view(): Promise<Answer<InboxView>> {
    const e = await room.enter();
    if (!e.ok) return e.answer;
    return { status: 200, ...(await tx((t) => readInbox(t, e.floor.businessId))) };
  }

  /** Write down a reply that came back about a house. Nothing is sent. */
  async function record(propertyId: string, body: unknown): Promise<Answer<{ reply: ReplyView }>> {
    const now = deps.clock();
    const parsed = parseReply(body, true, now);
    if (!parsed.ok) return { status: 422, reason: parsed.reason };
    if (!isUuid(propertyId)) return { status: 404 };
    const e = await room.enter();
    if (!e.ok) return e.answer;
    if (!mayPrepare(e.actor)) return NOT_PERMITTED;
    const f = parsed.fields;
    const made = await tx(async (t): Promise<Answer<{ reply: ReplyView }>> => {
      const house = (await t.query("select 1 from properties where property_id = $1 and business_id = $2", [propertyId, e.floor.businessId])).rows[0];
      if (!house) return { status: 404 };
      const row = (await t.query(
        `insert into property_replies (property_reply_id, tenant_id, business_id, property_id, received_at, how, from_whom, said, source, recorded_by, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, 'recorded', $9, $10, $10) returning *`,
        [randomUUID(), tenantId, e.floor.businessId, propertyId, f.at, f.how, f.from, f.said, e.actor.memberId, now])).rows[0];
      // A fixed line and no payload: never which house, and never a word of what was said.
      await roomEvent(t, { tenantId, businessId: e.floor.businessId, now, reasonCode: "reply_recorded", summary: "A reply was written down for a house" });
      return { status: 200, reply: viewReply(row, e.actor) };
    });
    if (made.status === 200) deps.changed();
    return made;
  }

  /** The reply, for whoever may change it: the member who wrote it down, or the client. */
  async function held(t: Tx, replyId: string, businessId: string, actor: Member): Promise<{ ok: true; row: Row } | { ok: false; answer: { status: 404 } | { status: 409 | 403; reason: string } }> {
    const row = (await t.query("select * from property_replies where property_reply_id = $1 and business_id = $2 for update", [replyId, businessId])).rows[0];
    if (!row) return { ok: false, answer: { status: 404 } };
    if (row.removed_at) return { ok: false, answer: { status: 409, reason: "already_removed" } };
    if (!mayChange(row, actor)) return { ok: false, answer: { status: 409, reason: row.source === "recorded" ? "not_yours" : "not_typed_in" } };
    return { ok: true, row };
  }

  /** Put a reply right: when it came, how, from whom, or what was said. */
  async function correct(replyId: string, body: unknown): Promise<Answer<{ reply: ReplyView }>> {
    const now = deps.clock();
    const parsed = parseReply(body, false, now);
    if (!parsed.ok) return { status: 422, reason: parsed.reason };
    if (!isUuid(replyId)) return { status: 404 };
    const e = await room.enter();
    if (!e.ok) return e.answer;
    if (!mayPrepare(e.actor)) return NOT_PERMITTED;
    const f = parsed.fields;
    const done = await tx(async (t): Promise<Answer<{ reply: ReplyView }>> => {
      const found = await held(t, replyId, e.floor.businessId, e.actor);
      if (!found.ok) return found.answer;
      const row = (await t.query(
        "update property_replies set received_at = coalesce($2, received_at), how = coalesce($3, how), from_whom = coalesce($4, from_whom), said = coalesce($5, said), updated_at = $6 where property_reply_id = $1 returning *",
        [replyId, f.at ?? null, f.how ?? null, f.from ?? null, f.said ?? null, now])).rows[0];
      await roomEvent(t, { tenantId, businessId: e.floor.businessId, now, reasonCode: "reply_corrected", summary: "A reply written down for a house was corrected" });
      return { status: 200, reply: viewReply(row, e.actor) };
    });
    if (done.status === 200) deps.changed();
    return done;
  }

  /** Take away a reply that was typed by mistake. Its words are blanked; that it was there, and who took it away, is kept. */
  async function remove(replyId: string, body: unknown): Promise<Answer<{ ok: true }>> {
    const given = onlyKeys(body, []);
    if (!given.ok) return { status: 422, reason: "taking a reply away takes nothing with it" };
    if (!isUuid(replyId)) return { status: 404 };
    const e = await room.enter();
    if (!e.ok) return e.answer;
    if (!mayPrepare(e.actor)) return NOT_PERMITTED;
    const now = deps.clock();
    const done = await tx(async (t): Promise<Answer<{ ok: true }>> => {
      const found = await held(t, replyId, e.floor.businessId, e.actor);
      if (!found.ok) return found.answer;
      await t.query("update property_replies set said = '', removed_at = $2, removed_by = $3, updated_at = $2 where property_reply_id = $1", [replyId, now, e.actor.memberId]);
      await roomEvent(t, { tenantId, businessId: e.floor.businessId, now, reasonCode: "reply_removed", summary: "A reply written down for a house was taken away" });
      return { status: 200, ok: true };
    });
    if (done.status === 200) deps.changed();
    return done;
  }

  /** The client has dealt with what came back about a house: its replies no longer ask for an answer. */
  async function dealtWith(propertyId: string, body: unknown): Promise<Answer<{ ok: true; replies: number }>> {
    const given = onlyKeys(body, []);
    if (!given.ok) return { status: 422, reason: "marking a house as dealt with takes nothing with it" };
    if (!isUuid(propertyId)) return { status: 404 };
    const e = await room.enter();
    if (!e.ok) return e.answer;
    if (!mayPrepare(e.actor)) return NOT_PERMITTED;
    const now = deps.clock();
    const done = await tx(async (t): Promise<Answer<{ ok: true; replies: number }>> => {
      const house = (await t.query("select 1 from properties where property_id = $1 and business_id = $2", [propertyId, e.floor.businessId])).rows[0];
      if (!house) return { status: 404 };
      const marked = await t.query("update property_replies set dealt_at = $2, dealt_by = $3, updated_at = $2 where property_id = $1 and removed_at is null and dealt_at is null", [propertyId, now, e.actor.memberId]);
      if ((marked.rowCount ?? 0) === 0) return { status: 409, reason: "nothing_to_deal_with" };
      await roomEvent(t, { tenantId, businessId: e.floor.businessId, now, reasonCode: "replies_dealt_with", summary: "The replies about a house were marked as dealt with" });
      return { status: 200, ok: true, replies: marked.rowCount ?? 0 };
    });
    if (done.status === 200) deps.changed();
    return done;
  }

  /** Save the client's note on a house. One note a house: saving again replaces it, and saving nothing clears it. */
  async function saveNote(propertyId: string, body: unknown): Promise<Answer<{ note: NoteView | null }>> {
    const given = onlyKeys(body, ["note"]);
    if (!given.ok) return { status: 422, reason: `a note is its text and nothing else: ${given.extra.slice(0, 3).join(", ")}` };
    const text = given.b.note;
    if (typeof text !== "string") return { status: 422, reason: "note must be text" };
    const note = text.trim();
    if (note.length > MAX_NOTE) return { status: 422, reason: `a note must be at most ${MAX_NOTE} characters` };
    if (!isUuid(propertyId)) return { status: 404 };
    const e = await room.enter();
    if (!e.ok) return e.answer;
    if (!mayPrepare(e.actor)) return NOT_PERMITTED;
    const now = deps.clock();
    const done = await tx(async (t): Promise<Answer<{ note: NoteView | null }>> => {
      const house = (await t.query("select 1 from properties where property_id = $1 and business_id = $2", [propertyId, e.floor.businessId])).rows[0];
      if (!house) return { status: 404 };
      await t.query(
        `insert into property_notes (tenant_id, business_id, property_id, note, updated_by, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $6)
         on conflict (tenant_id, property_id) do update set note = excluded.note, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        [tenantId, e.floor.businessId, propertyId, note, e.actor.memberId, now]);
      await roomEvent(t, { tenantId, businessId: e.floor.businessId, now, reasonCode: "note_saved", summary: "A note on a house was saved" });
      return { status: 200, note: note ? { text: note, savedAt: now.toISOString() } : null };
    });
    if (done.status === 200) deps.changed();
    return done;
  }

  return { view, record, correct, remove, dealtWith, saveNote };
}
