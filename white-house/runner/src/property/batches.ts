import { createHash, randomUUID } from "node:crypto";
import { postLetterAction } from "../control/action-types.js";
import { readKillSwitch, readRung } from "../control/config.js";
import { isUuid, type Tx } from "../control/db.js";
import { canonicalJson } from "../control/hash.js";
import type { Member } from "../control/members.js";
import { API_STATUS, clientName, DRY_RUN_LETTER_NOTE, mayApprove, mayPrepare, roomEvent, type Answer, type PropertyDeps, type Row, type Status } from "./common.js";
import { filterSql, parseFilter, type LeadFilter } from "./leads.js";
import {
  BATCH_SET_ASIDE, blockedReason, LETTER_ACTION, lintLetter, OWNER_GREETING, payloadOf, privacyWording, setAsideBatchLetters, setAsideLetters, THE_OWNER, type Letters,
} from "./letters.js";
import { hashPayload } from "../control/hash.js";
import { storedTemplate, templateForDraft } from "./template-store.js";
import { buildLetter, letterClosing, PRIVACY_PLACEHOLDER } from "./templates.js";

/**
 * Letters prepared together: "prepare letters for the top N leads that match this filter". Each is a letter to
 * "The Owner" at the lead's own address, made and put to wait by exactly the code that makes one letter
 * (letters.ts): the same template, the same checks, the same gateway, rung and daily cap, one approval each.
 *
 *   - which leads              not on the market, still on the list, not passed on, not written to already, not on
 *                              the do-not-contact list; best rank first; 200 at most
 *   - what the client is shown the count, the exact final text of the first three letters, and the template they
 *                              were all made from. What was shown is hashed (every letter's own hash is in it)
 *   - ONE yes                  names that hash. It is refused unless it is the hash of what was last shown, and of
 *                              what the letters still are at that moment. It is then recorded on every letter, one
 *                              at a time, through the same approval path as a letter approved alone. Nothing here
 *                              writes an approval or posts anything itself
 *   - the daily cap            is the gateway's, checked as each letter is carried out. When the day's cap is used
 *                              up, the rest keep their yes and wait: they are tried again when the client next
 *                              presses the button, until the yes runs out (a day after the letter was prepared)
 *   - dry run                  every yes is recorded and used up there and then, as for one letter. Nothing is posted
 */

export const MAX_BATCH = 200;
/** How many letters are shown in full before the yes. */
export const SHOWN_IN_FULL = 3;
/** Reasons a house's earlier letter does not count as "written to already": it was only ever replaced or set aside with its batch. */
const NOT_A_LETTER = ["replaced_by_a_newer_draft", BATCH_SET_ASIDE];

export interface BatchLetterView {
  id: string;
  propertyId: string;
  status: string;
  /** The recipient block as it is printed: "The Owner", then the house's own address. */
  recipient: string[];
  body: string;
  /** The hash of exactly what a yes would post. */
  payloadHash: string | null;
}

export interface BatchView {
  id: string;
  createdAt: string;
  /** How many were asked for, and how many letters were prepared. */
  asked: number;
  prepared: number;
  /** Why preparing stopped before the number asked for, when it did. */
  stopped: string | null;
  filter: LeadFilter;
  /** How many letters a yes now would cover: those waiting for one, and those whose yes stands and have not gone. */
  count: number;
  /** The first three of them, in full. */
  first: BatchLetterView[];
  /** The words they were all made from, and the closing and small print that code adds to every one. */
  template: { body: string; closing: string; smallPrint: string; privacySupplied: boolean };
  /** Send this back with the yes: the hash of what is shown here. */
  shownHash: string;
  /** Where every letter of the batch stands. */
  standing: { waiting: number; approved: number; approvedNotSent: number; posted: number; failed: number; setAside: number; held: number };
  decidedAt: string | null;
  mode: "dry_run" | "live";
}

export interface BatchResult {
  /** Letters the yes was recorded on by this press. */
  yes: number;
  posted: number;
  /** Yes recorded in dry run: nothing posted. */
  approvedNotSent: number;
  /** Yes recorded and standing, not posted yet, with why (the day's cap, no post service). */
  waiting: number;
  waitingFor: Record<string, number>;
  /** Letters that could not be approved, with why. */
  refused: number;
  refusedFor: Record<string, number>;
  note: string | null;
}

type Entered = { ok: true; floor: { businessId: string; slug: string }; actor: Member } | { ok: false; answer: { status: 404 } | { status: 403; reason: string } };
const sha = (value: unknown): string => createHash("sha256").update(canonicalJson(value)).digest("hex");
const linesOf = (address: string): string[] => address.split("\n").map((l) => l.trim()).filter(Boolean);

export function createBatches(deps: PropertyDeps, room: { enter: () => Promise<Entered>; letters: Letters }) {
  const { db, tenantId } = deps;
  const { letters } = room;
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.tx(tenantId, fn);
  let preparing = false;

  /** The batch's letters, best rank first. */
  const lettersOf = (t: Tx, batchId: string): Promise<Row[]> => t.query(
    `select l.*, p.lead_rank from property_letters l join properties p on p.property_id = l.property_id
      where l.batch_id = $1 order by p.lead_rank, p.address_key, l.property_letter_id`, [batchId]).then((r) => r.rows);

  /** Which of a batch's letters a yes now would cover. In dry run a yes already recorded is spent and is not asked for twice. */
  const coveredBy = (row: Row): boolean => row.status === "waiting" || row.status === "approved" || (row.status === "approved_not_sent" && deps.mode === "live");

  /** The hash of what a yes would cover: the batch, and every covered letter with its own hash, in order. */
  const hashOf = (batchId: string, rows: Row[]): string => sha({ batch: batchId, letters: rows.filter(coveredBy).map((r) => [r.property_letter_id, hashPayload(payloadOf(r))]) });

  async function read(t: Tx, batch: Row): Promise<BatchView> {
    const rows = await lettersOf(t, batch.property_letter_batch_id);
    const covered = rows.filter(coveredBy);
    const privacy = await privacyWording(t, batch.business_id);
    const template = (await storedTemplate(t, batch.business_id, "letter")).template;
    const stored = await templateForDraft(t, batch.business_id, "letter");
    const count = (statuses: string[]) => rows.filter((r) => statuses.includes(r.status)).length;
    return {
      id: batch.property_letter_batch_id, createdAt: (batch.created_at as Date).toISOString(), asked: Number(batch.asked), prepared: Number(batch.prepared), stopped: batch.stopped ?? null,
      filter: batch.filter as LeadFilter, count: covered.length,
      first: covered.slice(0, SHOWN_IN_FULL).map((r): BatchLetterView => ({
        id: r.property_letter_id, propertyId: r.property_id, status: API_STATUS[r.status as Status] ?? r.status,
        recipient: [r.owner_name as string, ...linesOf(r.owner_address as string)], body: r.body, payloadHash: hashPayload(payloadOf(r)),
      })),
      template: { body: template.body, closing: letterClosing((await clientName(t)) ?? "", stored.ok ? stored.contact : null), smallPrint: privacy ?? PRIVACY_PLACEHOLDER, privacySupplied: privacy !== null },
      shownHash: hashOf(batch.property_letter_batch_id, rows),
      standing: {
        waiting: count(["waiting"]), approved: count(["approved"]), approvedNotSent: count(["approved_not_sent"]), posted: count(["sent", "sending"]), failed: count(["failed"]),
        setAside: count(["not_sent"]), held: count(["draft", "scheduled"]),
      },
      decidedAt: batch.decided_at ? (batch.decided_at as Date).toISOString() : null, mode: deps.mode,
    };
  }

  const load = (t: Tx, id: string, businessId: string) => t.query("select * from property_letter_batches where property_letter_batch_id = $1 and business_id = $2", [id, businessId]).then((r) => r.rows[0] as Row | undefined);

  /**
   * Show a batch: the count, the first three letters in full, and the template. What is shown is written down
   * against the batch, so a yes can only ever be for what was shown. A letter whose wait for a yes ran out is put
   * to wait again first, by the ordinary path, so that it can be shown and approved.
   */
  async function view(id: string): Promise<Answer<{ batch: BatchView }>> {
    const e = await room.enter();
    if (!e.ok) return e.answer;
    if (!isUuid(id)) return { status: 404 };
    if (!(await tx((t) => load(t, id, e.floor.businessId)))) return { status: 404 };
    await letters.sync();
    if (mayPrepare(e.actor)) {
      const lapsed = await tx((t) => t.query("select property_letter_id from property_letters where batch_id = $1 and status = 'draft' order by created_at", [id])).then((r) => r.rows);
      for (const l of lapsed) await letters.propose(l.property_letter_id);
    }
    const now = deps.clock();
    return tx(async (t) => {
      const batch = await load(t, id, e.floor.businessId);
      if (!batch) return { status: 404 as const };
      const shown = await read(t, batch);
      await t.query("update property_letter_batches set shown_hash = $2, shown_at = $3 where property_letter_batch_id = $1", [id, shown.shownHash, now]);
      return { status: 200 as const, batch: shown };
    });
  }

  /** The batches made so far, newest first, each with where its letters stand. Nothing is marked as shown by this. */
  async function list(): Promise<Answer<{ batches: Pick<BatchView, "id" | "createdAt" | "asked" | "prepared" | "count" | "standing" | "decidedAt">[] }>> {
    const e = await room.enter();
    if (!e.ok) return e.answer;
    await letters.sync();
    return tx(async (t) => {
      const rows = (await t.query("select * from property_letter_batches where business_id = $1 and prepared > 0 order by created_at desc, property_letter_batch_id limit 20", [e.floor.businessId])).rows;
      const batches = [];
      for (const b of rows) {
        const { id, createdAt, asked, prepared, count, standing, decidedAt } = await read(t, b);
        batches.push({ id, createdAt, asked, prepared, count, standing, decidedAt });
      }
      return { status: 200 as const, batches };
    });
  }

  /**
   * Prepare letters to "The Owner" for the best-ranked leads that match a filter: `{ n, filter }`. Each is made and
   * put to the gateway to wait for a yes, one at a time, by the same code as a single letter. Nothing is approved here.
   */
  async function prepare(body: unknown): Promise<Answer<{ batch: BatchView }>> {
    const b = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const extra = Object.keys(b).filter((k) => k !== "n" && k !== "filter");
    if (extra.length > 0) return { status: 422, reason: `preparing letters takes how many and the filter, and nothing else: ${extra.slice(0, 3).join(", ")}` };
    if (typeof b.n !== "number" || !Number.isInteger(b.n) || b.n < 1 || b.n > MAX_BATCH) return { status: 422, reason: `n must be a whole number from 1 to ${MAX_BATCH}` };
    const n = b.n;
    if (b.filter !== undefined && (typeof b.filter !== "object" || b.filter === null || Array.isArray(b.filter))) return { status: 422, reason: "filter must be the filter the leads are shown by" };
    const parsed = parseFilter((b.filter ?? {}) as Record<string, unknown>);
    if (!parsed.ok) return { status: 422, reason: parsed.reason };
    const filter = parsed.filter;
    // A letter goes only to the owner of a house that is not for sale, and never about a lead that has left the list.
    if (filter.market === "on") return { status: 422, reason: "letters go only to houses that are not for sale" };
    if (!filter.onList) return { status: 422, reason: "a lead that is no longer on the list gets no letter" };
    const e = await room.enter();
    if (!e.ok) return e.answer;
    if (!mayPrepare(e.actor)) return { status: 403, reason: "not_permitted" };
    if (preparing) return { status: 409, reason: "already_preparing" };
    preparing = true;
    try {
      const now = deps.clock();
      const batchId = randomUUID();
      // Everything that would stop every letter is looked at once, before any is made.
      const start = await tx(async (t): Promise<{ ok: true; candidates: string[] } | { ok: false; reason: string }> => {
        if (await readKillSwitch(t, e.floor.businessId)) return { ok: false, reason: "kill_switch" };
        const signer = await clientName(t);
        if (!signer) return { ok: false, reason: "no_client" };
        const stored = await templateForDraft(t, e.floor.businessId, "letter");
        if (!stored.ok) return { ok: false, reason: "template_not_valid" };
        const privacy = await privacyWording(t, e.floor.businessId);
        if (deps.mode === "live" && !privacy) return { ok: false, reason: "privacy_wording_missing" };
        if (Math.min(await readRung(t, e.floor.businessId, LETTER_ACTION), postLetterAction.maxRung) < 2) return { ok: false, reason: "recommend_only" };
        const params: unknown[] = [e.floor.businessId];
        const where = filterSql({ ...filter, market: "off" }, params);
        // A few more than asked for, in case one is passed on or written to while the letters are being made.
        const found = await t.query(
          `select p.property_id, p.address, p.postcode from properties p
            where ${where}
              and coalesce(p.lead ->> 'num', '') <> ''
              and coalesce((select d.decision from property_decisions d where d.property_id = p.property_id order by d.created_at desc, d.property_decision_id desc limit 1), '') <> 'pass'
              and not exists (select 1 from property_letters l where l.property_id = p.property_id and not (l.status = 'not_sent' and l.not_sent_reason = any ($${params.length + 1}::text[])))
              -- The house's own address on the do-not-contact list, keyed as postalKey() keys it.
              and not exists (select 1 from suppressions s where (s.business_id is null or s.business_id = p.business_id) and s.kind = 'postal_address'
                                 and s.value_key = trim(regexp_replace(lower(p.address || ' ' || p.postcode), '[^a-z0-9]+', ' ', 'g')))
            order by p.lead_rank, p.address_key limit $${params.length + 2}`, [...params, NOT_A_LETTER, n + 20]);
        const first = found.rows[0];
        if (!first) return { ok: false, reason: "no_leads_match" };
        // The letter as it would be for the first of them. If the client's wording still has a part to fill in, or does
        // not fit the page, every letter would fail the same check: say so now and make none.
        const trial = { owner_name: THE_OWNER, owner_address: `${first.address}\n${first.postcode}`, body: buildLetter(stored.template, { ownerName: OWNER_GREETING, address: first.address, postcode: first.postcode, clientName: signer, contact: stored.contact }) };
        if (lintLetter(trial, privacy, signer).length > 0) return { ok: false, reason: "letter_not_ready" };
        await t.query("insert into property_letter_batches (property_letter_batch_id, tenant_id, business_id, filter, asked, created_by, created_at) values ($1, $2, $3, $4::jsonb, $5, $6, $7)",
          [batchId, tenantId, e.floor.businessId, JSON.stringify(filter), n, e.actor.memberId, now]);
        return { ok: true, candidates: found.rows.map((r) => r.property_id as string) };
      });
      if (!start.ok) return { status: 409, reason: start.reason };

      let prepared = 0;
      let stopped: string | null = null;
      for (const propertyId of start.candidates) {
        if (prepared >= n) break;
        // Checked again by the letters' own rule in the moment before each is made: on the do-not-contact list, passed on
        // or taken off the list a moment ago, it is passed over and no draft is made.
        if (await tx((t) => blockedReason(t, propertyId, null))) continue;
        const made = await letters.create(propertyId, { toTheOwner: true }, { batchId });
        if (made.status !== 200) continue;
        if (made.letter.status === API_STATUS.waiting) { prepared += 1; continue; }
        // It was made and could not be put to wait. Whatever stopped it (the gateway's own refusal, say) would stop
        // the next one too: this one is set aside and preparing stops here.
        stopped = made.held ?? "not_prepared";
        await tx((t) => setAsideLetters(t, tenantId, propertyId, BATCH_SET_ASIDE, deps.clock()));
        break;
      }
      await tx(async (t) => {
        await t.query("update property_letter_batches set prepared = $2, stopped = $3 where property_letter_batch_id = $1", [batchId, prepared, stopped]);
        // A count only: never which houses.
        await roomEvent(t, { tenantId, businessId: e.floor.businessId, now: deps.clock(), reasonCode: "letters_prepared", summary: `${prepared} letters to owners were prepared together`, payload: { prepared, asked: n } });
      });
      deps.changed();
      // Every lead that matched was taken in the moment between choosing and making: there is nothing to show.
      if (prepared === 0 && !stopped) return { status: 409, reason: "no_leads_match" };
      return view(batchId);
    } finally {
      preparing = false;
    }
  }

  /**
   * The client's one answer for a batch: `{ decision: "send", shownHash }` or `{ decision: "dont_send" }`.
   * A yes is for what was shown and nothing else, and is then given to each letter through `letters.decide`: the
   * approval, the dry run, the cap and the post are all that code's and the gateway's.
   */
  async function decide(id: string, body: unknown): Promise<Answer<{ result: BatchResult; batch: BatchView }>> {
    const { decision, shownHash } = (body ?? {}) as { decision?: unknown; shownHash?: unknown };
    if (decision !== "send" && decision !== "dont_send") return { status: 422, reason: "decision must be send or dont_send" };
    if (decision === "send" && (typeof shownHash !== "string" || !/^[0-9a-f]{64}$/.test(shownHash))) return { status: 422, reason: "shownHash is needed with send: the hash of what you were shown" };
    const e = await room.enter();
    if (!e.ok) return e.answer;
    if (!isUuid(id)) return { status: 404 };
    const batch = await tx((t) => load(t, id, e.floor.businessId));
    if (!batch) return { status: 404 };
    const now = deps.clock();
    if (!mayApprove(e.actor)) {
      await tx((t) => roomEvent(t, { tenantId, businessId: e.floor.businessId, now, reasonCode: "wrong_account", summary: "An answer to a batch of letters from an account that may not approve was ignored" }));
      return { status: 409, reason: "wrong_account" };
    }
    const result: BatchResult = { yes: 0, posted: 0, approvedNotSent: 0, waiting: 0, waitingFor: {}, refused: 0, refusedFor: {}, note: null };
    const after = async (): Promise<Answer<{ result: BatchResult; batch: BatchView }>> => {
      const shown = await view(id);
      return shown.status === 200 ? { status: 200, result, batch: shown.batch } : shown;
    };

    if (decision === "dont_send") {
      await tx(async (t) => {
        const n = await setAsideBatchLetters(t, tenantId, id, now);
        await roomEvent(t, { tenantId, businessId: e.floor.businessId, now, reasonCode: "letters_set_aside", summary: `${n} letters prepared together were set aside`, payload: { setAside: n } });
      });
      deps.changed();
      return after();
    }

    await letters.sync();
    // The yes must be for what was last shown, and what was shown must still be what the letters are.
    const ready = await tx(async (t) => {
      const rows = await lettersOf(t, id);
      const current = hashOf(id, rows);
      if (!batch.shown_hash || batch.shown_hash !== shownHash || current !== shownHash) return { ok: false as const, reason: batch.shown_hash ? "not_what_was_shown" : "not_shown" };
      const covered = rows.filter(coveredBy);
      if (covered.length === 0) return { ok: false as const, reason: "nothing_to_approve" };
      await t.query("update property_letter_batches set decided_by = $2, decided_at = $3, decided_hash = $4 where property_letter_batch_id = $1", [id, e.actor.memberId, now, shownHash]);
      await roomEvent(t, { tenantId, businessId: e.floor.businessId, now, reasonCode: "letters_batch_yes", summary: `The client said yes to ${covered.length} letters shown together`, payload: { letters: covered.length } });
      return { ok: true as const, covered: covered.map((r) => ({ id: r.property_letter_id as string, payloadHash: hashPayload(payloadOf(r)) })) };
    });
    if (!ready.ok) return { status: 409, reason: ready.reason };

    const tally = (into: Record<string, number>, why: string) => { into[why] = (into[why] ?? 0) + 1; };
    for (const l of ready.covered) {
      // One letter at a time, by the same route as its own "Post it" button.
      const r = await letters.decide(l.id, { decision: "send", payloadHash: l.payloadHash });
      if (r.status !== 200) { result.refused += 1; tally(result.refusedFor, "reason" in r ? r.reason : "not_found"); continue; }
      const { status, reason } = r.result;
      if (status === API_STATUS.approved_not_sent) { result.yes += 1; result.approvedNotSent += 1; }
      else if (status === API_STATUS.sent || status === API_STATUS.sending) { result.yes += 1; result.posted += 1; }
      else if (status === API_STATUS.approved) { result.yes += 1; result.waiting += 1; tally(result.waitingFor, reason ?? "not_posted_yet"); }
      else if (status === API_STATUS.failed) { result.yes += 1; result.refused += 1; tally(result.refusedFor, reason ?? "failed"); }
      else { result.refused += 1; tally(result.refusedFor, reason ?? status); }
    }
    if (deps.mode === "dry_run") result.note = DRY_RUN_LETTER_NOTE.replace("this letter", "these letters");
    deps.changed();
    return after();
  }

  return { prepare, view, list, decide };
}

export type Batches = ReturnType<typeof createBatches>;
