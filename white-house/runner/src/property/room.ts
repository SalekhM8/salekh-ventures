import { randomUUID } from "node:crypto";
import { readCurrent, setConfig } from "../control/config.js";
import { isUuid, type Tx } from "../control/db.js";
import { emitEvent } from "../control/events.js";
import { finishRun, startRun } from "../control/runs.js";
import {
  checkRecipient, DEPARTMENT, EMAIL, hasPlaceholder, isOwner, latestDecision, mayApprove, mayPrepare, OPEN, postalKey, propertyFloor, roomEvent,
  type Answer, type PropertyDeps, type Row,
} from "./common.js";
import { parseList, storeList, type ImportCounts } from "./import.js";
import { createAuto } from "./auto.js";
import { createBatches } from "./batches.js";
import { createInbox, needsReply, noteOf, repliesOf, type NoteView, type ReplyView } from "./inbox.js";
import { checksOf, createDesk, gradeOf, type ChecksView, type GradeView } from "./desk.js";
import { createLeads, type Lead } from "./leads.js";
import { createLetters, LETTER_ACTION, privacyWording, setAsideLetters, type LetterView } from "./letters.js";
import { createNotices } from "./notices.js";
import { createPipeline } from "./pipeline.js";
import { AGENT_EMAIL_ACTION, createMessages, setAsideMessages, type MessageView } from "./messages.js";
import { createTemplates } from "./template-store.js";
import { LETTER_WORDING_KEY, MAX_PRIVACY_CHARS } from "./templates.js";
import { createViewings, viewingsByHouse, type ViewingView } from "./viewings.js";
import { gatherWeekly, renderWeekly, weeklyTitle } from "./weekly.js";

/**
 * The Property room as the API sees it: the client's houses and leads, what the client decided about each, the emails and
 * letters drafted for them, the viewings recorded for them, and the weekly summary. Everything here is for ONE tenant with ONE Property floor.
 * A tenant with no Property floor (the owner's own house) has none of it: every call answers 404.
 *
 * Who may do what, on a client's tenant:
 *   the client (may approve)  everything about their own houses: decide, draft, edit, say yes
 *   the owner                 import the list, read everything, prepare drafts, type an agent's details, record a
 *                             viewing, set the letter wording, read the decisions back. Never decides for the
 *                             client, never says yes
 *   a viewer                  reads
 */

export interface HouseView {
  id: string;
  address: string;
  postcode: string;
  /** "on": for sale through an estate agent. "off": not on the market. */
  market: "on" | "off";
  /** Whole pounds: the asking price, or the list's own valuation for a house that is not on the market. null: a lead that is not for sale has no price. */
  price: number | null;
  priceKind: "asking" | "its value today" | null;
  listingUrl: string | null;
  /** The estate agent, when a person has given one. Never looked up. */
  agent: { name: string | null; email: string; source: "import" | "typed" } | null;
  listVersion: string | null;
  /** The house's row from the list file, whole and unchanged: the deal sheet is drawn from this. null: a lead with no full sheet. */
  sheet: unknown;
  /** The lead as it was imported (the two ratings and the reason for each, the signs, the cautions, the next step). null: a house on the short list only. */
  lead: Lead | null;
  /** The version of the leads list that last named it, and whether the newest complete list still does. */
  leadVersion: string | null;
  onList: boolean;
  decision: DecisionView | null;
  /** What is in hand for this house: drafts, things waiting for a yes, things approved and not yet gone. */
  open: { type: "email" | "letter"; id: string; kind: string | null; status: string }[];
  /** Every viewing recorded for this house, in the order they happen. */
  viewings: ViewingView[];
}

/** The next few viewings that are booked and still to come, and how many there are in all. */
export interface ComingUp { total: number; viewings: { id: string; propertyId: string; at: string; how: string; address: string; postcode: string }[] }

export interface DecisionView { decision: "interested" | "pass"; reason: string | null; at: string }

/**
 * A house with a sheet always shows a price: the row's own, or (when a later leads list has said it is no longer
 * for sale at that price) the figure the sheet itself was worked at.
 */
const viewHouse = (row: Row, decision: DecisionView | null, open: HouseView["open"], viewings: ViewingView[]): HouseView => {
  const sheet = row.sheet as { price?: unknown; price_kind?: unknown } | null;
  const fromSheet = row.price === null && sheet && typeof sheet.price === "number";
  return {
    id: row.property_id, address: row.address, postcode: row.postcode, market: row.market,
    price: row.price !== null ? Number(row.price) : fromSheet ? Number(sheet.price) : null,
    priceKind: row.price !== null ? row.price_kind : fromSheet ? (sheet.price_kind as HouseView["priceKind"]) : null,
    listingUrl: row.listing_url ?? null,
    agent: row.agent_email ? { name: row.agent_name ?? null, email: row.agent_email, source: row.agent_source } : null,
    listVersion: row.list_version ?? null, sheet: row.sheet ?? null, lead: (row.lead as Lead | null) ?? null, leadVersion: row.lead_version ?? null, onList: row.on_list !== false,
    decision, open, viewings,
  };
};

const MAX_REASON = 1000;
/** A line from the list's maker saying what the two ratings mean. Kept as a setting, shown once above the houses. */
const RATINGS_NOTE_KEY = "property.ratings_note";
const MAX_RATINGS_NOTE = 1200;
/** The client's area, as the owner wrote it ("North West"): the small word beside the wordmark. Kept as a setting. Unset: nothing is shown. */
const AREA_KEY = "property.room_area";
const MAX_AREA = 40;
const WEEKLY_TITLE_PREFIX = "Weekly summary";

export function createProperty(deps: PropertyDeps) {
  const { db, tenantId } = deps;
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.tx(tenantId, fn);
  const messages = createMessages(deps);
  const letters = createLetters(deps);
  const templates = createTemplates(deps);
  const auto = createAuto(deps);
  const viewings = createViewings(deps);
  const notices = createNotices(deps);
  const floor = () => tx(propertyFloor);

  /** The floor and who is asking, or the answer to give when either is missing. */
  async function enter(): Promise<{ ok: true; floor: { businessId: string; slug: string }; actor: NonNullable<Awaited<ReturnType<PropertyDeps["actor"]>>> } | { ok: false; answer: { status: 404 } | { status: 403; reason: string } }> {
    const f = await floor();
    if (!f) return { ok: false, answer: { status: 404 } };
    const actor = await deps.actor();
    if (!actor || !actor.active) return { ok: false, answer: { status: 403, reason: "not_permitted" } };
    return { ok: true, floor: f, actor };
  }
  const NOT_PERMITTED = { status: 403 as const, reason: "not_permitted" };
  // Leads, and letters prepared together for them. When a list of leads is complete the client is told how many are new: once for the list.
  const leads = createLeads(deps, { enter, onComplete: async (businessId, added, version) => void (await notices.newHouses(businessId, added, `leads:${version}`)) });
  const batches = createBatches(deps, { enter, letters });
  // Where each house the client has done something about now stands. Read only.
  const pipeline = createPipeline(deps, { enter });
  // The conversations, the replies the client writes down, and the client's own note on a house.
  const inbox = createInbox(deps, { enter });
  // The sourcing desk: the houses worth a person's time with everything their list carries, and the works a person says each needs.
  const desk = createDesk(deps, { enter });

  // ---- the list ----

  /** Import the list of houses. The owner's job: the client does not load their own list. */
  async function importList(body: unknown, versionInQuery: string | null): Promise<Answer<{ imported: ImportCounts }>> {
    const e = await enter();
    if (!e.ok) return e.answer;
    if (!isOwner(e.actor)) return NOT_PERMITTED;
    // The file itself with ?version=, or { version, houses }.
    const wrapped = !Array.isArray(body) && typeof body === "object" && body !== null ? (body as { version?: unknown; houses?: unknown; ratings_note?: unknown }) : null;
    const parsed = parseList(wrapped ? wrapped.houses : body, wrapped ? (wrapped.version ?? versionInQuery) : versionInQuery);
    if (!parsed.ok) return { status: 422, reason: parsed.reason };
    // An optional line saying what the ratings mean. Plain text, one line; null takes it away. Checked before anything is stored.
    const note = wrapped?.ratings_note;
    if (note !== undefined && note !== null && (typeof note !== "string" || !note.trim() || note.length > MAX_RATINGS_NOTE || /[\r\n]/.test(note.trim()))) {
      return { status: 422, reason: `ratings_note must be text with no line breaks, at most ${MAX_RATINGS_NOTE} characters` };
    }
    const added: string[] = [];
    const importedAt = deps.clock();
    const imported = await tx((t) => storeList(t, { tenantId, businessId: e.floor.businessId, version: parsed.version, houses: parsed.houses, now: importedAt, added }));
    if (note !== undefined) {
      const current = await tx((t) => readCurrent(t, { businessId: e.floor.businessId, kind: "setting", key: RATINGS_NOTE_KEY }));
      const next = typeof note === "string" ? note.trim() : null;
      if (((current?.value as { note?: string | null } | undefined)?.note ?? null) !== next) {
        await setConfig(deps.uiDb, { tenantId, businessId: e.floor.businessId, kind: "setting", key: RATINGS_NOTE_KEY, value: { note: next }, memberId: e.actor.memberId, reason: "what the ratings mean, from the list that was imported", now: deps.clock() });
      }
    }
    deps.changed();
    // What the client's own settings say to do with houses that are new: draft for them (to go after the wait),
    // and tell the client how many arrived. Neither can undo the import: a failure here is logged and that is all.
    try {
      await auto.consider(e.floor.businessId, added);
      await notices.newHouses(e.floor.businessId, added.length, `import:${randomUUID()}`);
    } catch (err) {
      console.error(`after the import: ${err instanceof Error ? err.name : "error"} (the list itself was stored)`);
    }
    return { status: 200, imported };
  }

  async function openItems(t: Tx, businessId: string): Promise<Map<string, HouseView["open"]>> {
    const map = new Map<string, HouseView["open"]>();
    const add = (propertyId: string, item: HouseView["open"][number]) => map.set(propertyId, [...(map.get(propertyId) ?? []), item]);
    const m = await t.query("select property_message_id, property_id, kind, status from property_messages where business_id = $1 and status = any ($2::text[]) order by created_at, property_message_id", [businessId, OPEN]);
    for (const r of m.rows) add(r.property_id, { type: "email", id: r.property_message_id, kind: r.kind, status: r.status === "waiting" ? "waiting_for_you" : r.status });
    const l = await t.query("select property_letter_id, property_id, status from property_letters where business_id = $1 and status = any ($2::text[]) order by created_at, property_letter_id", [businessId, OPEN]);
    for (const r of l.rows) add(r.property_id, { type: "letter", id: r.property_letter_id, kind: null, status: r.status === "waiting" ? "waiting_for_you" : r.status });
    return map;
  }

  /**
   * Every house on the short list (those with a full sheet), in the list's own order within each tier, with where the
   * room stands: the mode, the mailbox, the post, the wording. The leads are read a page at a time, by `leads.list`.
   */
  async function houses(): Promise<Answer<{ houses: HouseView[]; comingUp: ComingUp; ratingsNote: string | null; area: string | null; mode: string; mailbox: { connected: boolean; address: string | null }; post: { connected: boolean }; letterWording: { supplied: boolean } }>> {
    const e = await enter();
    if (!e.ok) return e.answer;
    await messages.sync();
    await letters.sync();
    return tx(async (t) => {
      const rows = (await t.query(
        "select * from properties where business_id = $1 and sheet is not null order by coalesce((sheet ->> 'tier')::int, 99), list_position, address_key limit 5000", [e.floor.businessId])).rows;
      const latest = new Map<string, DecisionView>();
      const decided = await t.query(
        "select distinct on (property_id) property_id, decision, reason, created_at from property_decisions where business_id = $1 order by property_id, created_at desc, property_decision_id desc", [e.floor.businessId]);
      for (const d of decided.rows) latest.set(d.property_id, { decision: d.decision, reason: d.reason ?? null, at: (d.created_at as Date).toISOString() });
      const open = await openItems(t, e.floor.businessId);
      const viewed = await viewingsByHouse(t, e.floor.businessId);
      // The viewings still to come, soonest first, whichever house or lead each is for.
      const ahead = (await t.query(
        `select v.property_viewing_id, v.property_id, v.viewing_at, v.how, p.address, p.postcode, count(*) over ()::int as total
           from property_viewings v join properties p on p.property_id = v.property_id
          where v.business_id = $1 and v.status = 'booked' and v.viewing_at >= $2 order by v.viewing_at, v.property_viewing_id limit 5`, [e.floor.businessId, deps.clock()])).rows;
      return {
        status: 200 as const,
        houses: rows.map((r) => viewHouse(r, latest.get(r.property_id) ?? null, open.get(r.property_id) ?? [], viewed.get(r.property_id) ?? [])),
        comingUp: { total: Number(ahead[0]?.total ?? 0), viewings: ahead.map((v) => ({ id: v.property_viewing_id, propertyId: v.property_id, at: (v.viewing_at as Date).toISOString(), how: v.how, address: v.address, postcode: v.postcode })) },
        ratingsNote: (((await readCurrent(t, { businessId: e.floor.businessId, kind: "setting", key: RATINGS_NOTE_KEY }))?.value as { note?: string | null } | undefined)?.note) ?? null,
        area: (((await readCurrent(t, { businessId: e.floor.businessId, kind: "setting", key: AREA_KEY }))?.value as { area?: string | null } | undefined)?.area) ?? null,
        mode: deps.mode,
        mailbox: { connected: deps.mailbox !== null, address: deps.mailbox?.address ?? null },
        post: { connected: letters.postConnected },
        letterWording: { supplied: (await privacyWording(t, e.floor.businessId)) !== null },
      };
    });
  }

  /** One house: its sheet, every decision on it, its viewings, and every email and letter drafted for it. Personal data, on purpose. */
  async function house(id: string): Promise<Answer<{ house: HouseView; decisions: DecisionView[]; messages: MessageView[]; letters: LetterView[]; replies: ReplyView[]; needsReply: boolean; note: NoteView | null; grade: GradeView | null; checks: ChecksView | null }>> {
    const e = await enter();
    if (!e.ok) return e.answer;
    if (!isUuid(id)) return { status: 404 };
    await messages.sync();
    await letters.sync();
    return tx(async (t) => {
      const row = (await t.query("select * from properties where property_id = $1 and business_id = $2", [id, e.floor.businessId])).rows[0];
      if (!row) return { status: 404 as const };
      const decisions = (await t.query("select decision, reason, created_at from property_decisions where property_id = $1 order by created_at desc, property_decision_id desc limit 200", [id])).rows
        .map((d): DecisionView => ({ decision: d.decision, reason: d.reason ?? null, at: (d.created_at as Date).toISOString() }));
      const open = (await openItems(t, e.floor.businessId)).get(id) ?? [];
      const supplied = (await privacyWording(t, e.floor.businessId)) !== null;
      const viewed = (await viewingsByHouse(t, e.floor.businessId)).get(id) ?? [];
      return {
        status: 200 as const, house: viewHouse(row, decisions[0] ?? null, open, viewed), decisions, messages: await messages.list(t, id), letters: await letters.list(t, id, supplied),
        // What came back about it, as the client wrote it down, and the client's own note. Shown on this house's sheet and in the inbox, and nowhere else.
        replies: await repliesOf(t, id, e.actor), needsReply: await needsReply(t, id), note: await noteOf(t, id), grade: await gradeOf(t, id), checks: await checksOf(t, id),
      };
    });
  }

  // ---- the client's decision ----

  /** Interested, or Pass with the reason. The client's own call: recorded in their name, never changed, only added to. */
  async function decide(id: string, body: unknown): Promise<Answer<{ decision: DecisionView }>> {
    const { decision, reason } = (body ?? {}) as { decision?: unknown; reason?: unknown };
    if (decision !== "interested" && decision !== "pass") return { status: 422, reason: "decision must be interested or pass" };
    if (reason !== undefined && reason !== null && typeof reason !== "string") return { status: 422, reason: "reason must be text" };
    const why = typeof reason === "string" ? reason.trim() : "";
    if (decision === "pass" && !why) return { status: 422, reason: "a pass needs a reason: say why, so the next list is better" };
    if (why.length > MAX_REASON) return { status: 422, reason: `reason must be at most ${MAX_REASON} characters` };
    const e = await enter();
    if (!e.ok) return e.answer;
    if (!isUuid(id)) return { status: 404 };
    if (!mayApprove(e.actor)) return NOT_PERMITTED;
    const now = deps.clock();
    const done = await tx(async (t): Promise<Answer<{ decision: DecisionView }>> => {
      const row = (await t.query("select property_id from properties where property_id = $1 and business_id = $2 for update", [id, e.floor.businessId])).rows[0];
      if (!row) return { status: 404 };
      await t.query(
        "insert into property_decisions (tenant_id, business_id, property_id, decision, reason, member_id, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
        [tenantId, e.floor.businessId, id, decision, why || null, e.actor.memberId, now]);
      // A house passed on: whatever was in hand for it is set aside, and any yes or wait for one withdrawn.
      if (decision === "pass") {
        await setAsideMessages(t, tenantId, id, "house_passed", now);
        await setAsideLetters(t, tenantId, id, "house_passed", now);
      }
      // A fixed line and no payload: which house, and why, are never in an event.
      await roomEvent(t, { tenantId, businessId: e.floor.businessId, now, reasonCode: decision === "pass" ? "house_passed" : "house_interested", summary: decision === "pass" ? "The client passed on a house" : "The client marked a house as interested" });
      return { status: 200, decision: { decision, reason: why || null, at: now.toISOString() } };
    });
    deps.changed();
    return done;
  }

  /** Every decision, newest first, with the address and the reason: for whoever makes the next list. The owner's. */
  async function decisions(): Promise<Answer<{ decisions: (DecisionView & { propertyId: string; address: string; postcode: string; listVersion: string | null })[] }>> {
    const e = await enter();
    if (!e.ok) return e.answer;
    if (!isOwner(e.actor)) return NOT_PERMITTED;
    const rows = await tx((t) => t.query(
      `select d.decision, d.reason, d.created_at, p.property_id, p.address, p.postcode, coalesce(p.list_version, p.lead_version) as list_version
         from property_decisions d join properties p on p.property_id = d.property_id
        where d.business_id = $1 order by d.created_at desc, d.property_decision_id desc limit 5000`, [e.floor.businessId]));
    return { status: 200, decisions: rows.rows.map((d) => ({ propertyId: d.property_id, address: d.address, postcode: d.postcode, listVersion: d.list_version, decision: d.decision, reason: d.reason ?? null, at: (d.created_at as Date).toISOString() })) };
  }

  /** Type in the estate agent's name and email for a house on the market, or clear them (null). Given by a person, never looked up. */
  async function setAgent(id: string, body: unknown): Promise<Answer<{ house: HouseView }>> {
    const given = body === null || (typeof body === "object" && body !== null && Object.keys(body).length === 0) ? null : body;
    const recipient = checkRecipient(given);
    if (!recipient.ok) return { status: 422, reason: recipient.reason };
    const e = await enter();
    if (!e.ok) return e.answer;
    if (!isUuid(id)) return { status: 404 };
    if (!mayPrepare(e.actor)) return NOT_PERMITTED;
    const now = deps.clock();
    const done = await tx(async (t): Promise<Answer<{ ok: true }>> => {
      const row = (await t.query("select market from properties where property_id = $1 and business_id = $2 for update", [id, e.floor.businessId])).rows[0];
      if (!row) return { status: 404 };
      if (row.market !== "on") return { status: 409, reason: "not_on_the_market" };
      await t.query("update properties set agent_name = $2, agent_email = $3, agent_source = $4, agent_typed_by = $6, updated_at = $5 where property_id = $1",
        [id, recipient.to?.name ?? null, recipient.to?.email ?? null, recipient.to ? "typed" : null, now, recipient.to ? e.actor.memberId : null]);
      await roomEvent(t, { tenantId, businessId: e.floor.businessId, now, reasonCode: "agent_typed", summary: "An estate agent's details were typed in for a house" });
      return { status: 200, ok: true };
    });
    if (done.status !== 200) return done;
    // The client has just said who the agent is: if their settings say such a house is written to without asking, it is drafted now.
    if (recipient.to && mayApprove(e.actor)) await auto.consider(e.floor.businessId, [id]);
    const after = await house(id);
    return after.status === 200 ? { status: 200, house: after.house } : after;
  }

  // ---- who must never be contacted ----

  /** Add to the permanent do-not-contact list: an email address, a firm's domain, or a postal address. There is no taking one off. */
  async function suppress(body: unknown): Promise<Answer<{ ok: true; added: boolean }>> {
    const { kind, value, reason } = (body ?? {}) as { kind?: unknown; value?: unknown; reason?: unknown };
    if (kind !== "email" && kind !== "domain" && kind !== "postal_address") return { status: 422, reason: "kind must be email, domain or postal_address" };
    if (typeof value !== "string" || !value.trim() || value.length > 600) return { status: 422, reason: "value must be text" };
    if (typeof reason !== "string" || !reason.trim() || reason.length > 500) return { status: 422, reason: "a reason is needed, of at most 500 characters" };
    const v = value.trim().toLowerCase();
    const key = kind === "email" ? (EMAIL.test(v) ? v : null)
      : kind === "domain" ? (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v) ? v : null)
      : (postalKey(v).length >= 8 ? postalKey(v) : null);
    if (!key || key.length > 300) return { status: 422, reason: `that is not a valid ${kind === "postal_address" ? "postal address" : kind}` };
    const e = await enter();
    if (!e.ok) return e.answer;
    if (!mayPrepare(e.actor)) return NOT_PERMITTED;
    const added = await tx(async (t) => {
      const inserted = await t.query(
        "insert into suppressions (tenant_id, business_id, kind, value_key, reason, source, added_by) values ($1, $2, $3, $4, $5, 'manual', $6) on conflict (tenant_id, kind, value_key) do nothing",
        [tenantId, e.floor.businessId, kind, key, reason.trim(), e.actor.memberId]);
      if ((inserted.rowCount ?? 0) > 0) await roomEvent(t, { tenantId, businessId: e.floor.businessId, now: deps.clock(), reasonCode: "suppressed", summary: "An address was added to the do-not-contact list" });
      return (inserted.rowCount ?? 0) > 0;
    });
    deps.changed();
    return { status: 200, ok: true, added };
  }

  /** The do-not-contact list of this room, newest first. What was added, as it is matched (lower case, no punctuation), and why. */
  async function suppressions(): Promise<Answer<{ suppressions: { kind: string; value: string; reason: string; at: string }[] }>> {
    const e = await enter();
    if (!e.ok) return e.answer;
    const rows = await tx((t) => t.query(
      "select kind, value_key, reason, created_at from suppressions where business_id = $1 and kind in ('email', 'domain', 'postal_address') order by created_at desc, suppression_id limit 2000", [e.floor.businessId]));
    return { status: 200, suppressions: rows.rows.map((r) => ({ kind: r.kind as string, value: r.value_key as string, reason: r.reason as string, at: (r.created_at as Date).toISOString() })) };
  }

  /**
   * Store the agreed privacy wording for letters. The owner's, through the UI's role, as a new version of a setting.
   * This code never supplies the wording: it only refuses what is plainly not wording (empty, or still a placeholder).
   */
  async function setWording(body: unknown): Promise<Answer<{ ok: true; supplied: boolean }>> {
    const { privacy } = (body ?? {}) as { privacy?: unknown };
    if (typeof privacy !== "string" || !privacy.trim()) return { status: 422, reason: "privacy must be the agreed wording, as text" };
    if (privacy.length > MAX_PRIVACY_CHARS) return { status: 422, reason: `the wording must be at most ${MAX_PRIVACY_CHARS} characters` };
    if (hasPlaceholder(privacy)) return { status: 422, reason: "that still has a part in [square brackets]: it is a placeholder, not the agreed wording" };
    const e = await enter();
    if (!e.ok) return e.answer;
    if (!isOwner(e.actor)) return NOT_PERMITTED;
    await setConfig(deps.uiDb, {
      tenantId, businessId: e.floor.businessId, kind: "setting", key: LETTER_WORDING_KEY, value: { privacy: privacy.trim() },
      memberId: e.actor.memberId, reason: "the privacy wording for letters, supplied by the owner", now: deps.clock(),
    });
    deps.changed();
    return { status: 200, ok: true, supplied: true };
  }

  /** The client's area, for the small word beside the wordmark. The owner's to set; null takes it away. */
  async function setArea(body: unknown): Promise<Answer<{ ok: true; area: string | null }>> {
    const b = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    if (Object.keys(b).some((k) => k !== "area") || !("area" in b)) return { status: 422, reason: "give area: a few words, or null to show nothing" };
    const given = b.area;
    if (given !== null && (typeof given !== "string" || !given.trim() || given.trim().length > MAX_AREA || /[\r\n<>]/.test(given))) return { status: 422, reason: `area must be a few words, at most ${MAX_AREA} characters, or null` };
    const area = typeof given === "string" ? given.trim() : null;
    const e = await enter();
    if (!e.ok) return e.answer;
    if (!isOwner(e.actor)) return NOT_PERMITTED;
    await setConfig(deps.uiDb, { tenantId, businessId: e.floor.businessId, kind: "setting", key: AREA_KEY, value: { area }, memberId: e.actor.memberId, reason: "the client's area, shown beside the wordmark", now: deps.clock() });
    deps.changed();
    return { status: 200, ok: true, area };
  }

  // ---- the weekly summary ----

  /** The weekly summaries written so far, newest first. Each is read with GET /v1/outputs/:id. */
  async function summaries(): Promise<Answer<{ summaries: { id: string; title: string; at: string }[] }>> {
    const e = await enter();
    if (!e.ok) return e.answer;
    const rows = await tx((t) => t.query(
      "select output_id, title, created_at from outputs where business_id = $1 and department = $2 and title like $3 order by created_at desc, output_id limit 104",
      [e.floor.businessId, DEPARTMENT, `${WEEKLY_TITLE_PREFIX}%`]));
    return { status: 200, summaries: rows.rows.map((r) => ({ id: r.output_id, title: r.title, at: (r.created_at as Date).toISOString() })) };
  }

  /**
   * Write the weekly summary now: a run like any other (the kill switch stops it; it is on the record), with no
   * model and no cost. `trigger` says who asked: the schedule, or a person.
   */
  async function writeWeekly(businessId: string, trigger: "schedule" | "api"): Promise<{ status: 202; runId: string } | { status: 409; reason: string }> {
    const now = deps.clock();
    const started = await startRun(db, { tenantId, businessId, department: DEPARTMENT, trigger: `${trigger}:weekly-summary`, model: null }, { now });
    if (!started.started) return { status: 409, reason: started.reason === "budget_exceeded" ? "over_budget" : started.reason === "budget_not_configured" ? "no_budget" : started.reason };
    let ok = false;
    try {
      await messages.sync();
      await letters.sync();
      const data = await tx((t) => gatherWeekly(t, businessId, now, deps.mode));
      const outputId = randomUUID();
      // The agent tools' role is the only one that may add an output.
      await deps.agentDb.tx(tenantId, (t) => t.query(
        "insert into outputs (output_id, tenant_id, business_id, department, run_id, title, body, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)",
        [outputId, tenantId, businessId, DEPARTMENT, started.runId, weeklyTitle(now, data.timezone), renderWeekly(data), now]));
      await tx((t) => emitEvent(t, { tenantId, businessId, department: DEPARTMENT, runId: started.runId, type: "output", summary: "The weekly summary was written", payload: { outputId }, now }));
      ok = true;
      // The Friday summary, when the schedule wrote it: the client is told it is ready (a link, nothing from inside it).
      if (trigger === "schedule") await notices.weekly(businessId, outputId).catch(() => null);
    } finally {
      await finishRun(db, { tenantId, runId: started.runId, status: ok ? "done" : "failed", tokensIn: 0, tokensOut: 0, tokensCached: 0, costGbp: 0, ...(ok ? {} : { error: "weekly_summary_not_written" }) }, { now: deps.clock() });
      deps.changed();
    }
    return { status: 202, runId: started.runId };
  }

  /** On the minute: release what is due to go without asking, and send the client whatever notices are due. */
  async function tick(): Promise<{ released: number; stopped: number } | null> {
    const f = await floor();
    if (!f) return null;
    const done = await auto.tick(f.businessId);
    await notices.tick(f.businessId);
    return done;
  }

  /** The client's settings: read by the client and the owner, changed by the client alone. */
  async function settings(): Promise<Awaited<ReturnType<typeof auto.view>> | { status: 403; reason: string }> {
    const e = await enter();
    return e.ok ? auto.view() : e.answer;
  }

  /** An answer to one of the room's approvals given through the general approvals route. null: not one of the room's. */
  async function decideByApproval(actionType: string, approvalId: string, decision: "approve" | "reject", payloadHash: string | undefined) {
    if (actionType === AGENT_EMAIL_ACTION) return messages.decideByApproval(approvalId, decision, payloadHash);
    if (actionType === LETTER_ACTION) return letters.decideByApproval(approvalId, decision, payloadHash);
    return null;
  }

  /** The room's own guard for the routes that go straight to emails and letters: the floor exists and someone is signed in. */
  const guarded = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R | { status: 404 } | { status: 403; reason: string }> => {
    const e = await enter();
    return e.ok ? fn(...args) : e.answer;
  };

  return {
    floor, importList, houses, house, decide, decisions, setAgent, suppress, setWording, summaries, writeWeekly, decideByApproval, tick, settings, suppressions,
    importLeads: leads.importLeads, listLeads: leads.list, countLeads: leads.counts, pipeline: pipeline.view, setArea,
    inbox: inbox.view, recordReply: inbox.record, correctReply: inbox.correct, removeReply: inbox.remove, dealtWith: inbox.dealtWith, saveNote: inbox.saveNote,
    desk: desk.list, saveGrade: desk.saveGrade, saveChecks: desk.saveChecks, exportChecks: desk.exportChecks,
    prepareBatch: batches.prepare, viewBatch: batches.view, listBatches: batches.list, decideBatch: batches.decide,
    saveSettings: guarded(auto.save), confirmTemplate: guarded(templates.confirm),
    createMessage: guarded(messages.create), editMessage: guarded(messages.edit), decideMessage: guarded(messages.decide),
    listTemplates: guarded(templates.list), getTemplate: guarded(templates.get), saveTemplate: guarded(templates.save), resetTemplate: guarded(templates.reset), previewTemplate: guarded(templates.preview),
    createLetter: guarded(letters.create), editLetter: guarded(letters.edit), decideLetter: guarded(letters.decide), letterPdf: guarded(letters.pdf),
    recordViewing: guarded(viewings.record), setViewingStatus: guarded(viewings.setStatus),
  };
}

export type Property = ReturnType<typeof createProperty>;
