import { createHash, randomUUID } from "node:crypto";
import { autoLetterAction, postLetterAction } from "../control/action-types.js";
import { decideApproval } from "../control/approvals.js";
import { readRung } from "../control/config.js";
import type { Connector, ConnectorCall, ConnectorResult, ReadBackResult } from "../control/connectors/connector.js";
import type { PostProvider } from "../control/connectors/post.js";
import { isUniqueViolation, isUuid, lock, type Db, type Tx } from "../control/db.js";
import { ControlError } from "../control/errors.js";
import { emitEvent } from "../control/events.js";
import { hashPayload } from "../control/hash.js";
import {
  API_STATUS, clientName, closeDryRunApproval, DEPARTMENT, DRY_RUN_LETTER_NOTE, hasPlaceholder, latestDecision, mayApprove, mayPrepare, postalKey,
  POSTCODE, roomEvent, voidApproval, type Answer, type PropertyDeps, type Row, type Status,
} from "./common.js";
import { renderLetterPdf } from "./pdf.js";
import { privacyWording } from "./privacy.js";
import { templateForDraft } from "./template-store.js";
import { buildLetter, hasLetterClosing, PRIVACY_PLACEHOLDER } from "./templates.js";
export { privacyWording };

/**
 * Letters to the owners of houses that are not on the market. The owner is a private individual, so:
 *
 *   - post only                      there is no email or telephone field anywhere: not in the table, not in the
 *                                    action's payload, not in any route. A request that carries one is refused
 *   - never a looked-up name         the owner's name and address are typed in by a person from the title; no
 *                                    title details, no proposal (the database refuses the status as well)
 *   - or to "The Owner"              a letter may instead be addressed to "The Owner" at the house's own address:
 *                                    no title is looked up and no name is held at all. Every rule here applies to
 *                                    it exactly as to a letter with a typed name
 *   - what is approved is a file     the PDF is made when the letter is put to wait, kept, and its hash is part
 *                                    of the payload: what would be posted is that file, byte for byte
 *   - the privacy wording            is not written in this code. Until the owner stores the agreed wording the
 *                                    PDF carries a marked placeholder, and LIVE mode will not let a letter wait
 *                                    for a yes, be approved or go
 *   - every one needs the client's   the gateway: ceiling rung 2 in code; daily cap `letters_per_day`
 *     yes
 *   - dry run                        the yes is recorded and used up there and then; nothing is ever posted on it
 *   - suppressed, passed on          a suppressed postal address (the owner's, or the house's own) and a house the
 *                                    client passed on get no letter: checked before waiting, before the yes and
 *                                    in the moment before posting
 *   - no personal data in events     fixed summaries, no payload; the action type is private
 *
 * There is no post provider yet: `post` is an interface with a stub behind it. With none connected, a letter
 * approved in live mode stays approved and nothing is posted.
 */

export const LETTER_ACTION = postLetterAction.name;
/** The same letter on the client's standing instruction. */
export const AUTO_LETTER_ACTION = autoLetterAction.name;
const MAX_BODY = 4000;
const NAME_PLACEHOLDER = "[the owner's name, from the title]";
/** Who a letter is addressed to when no name is held: this exact text, at the house's own address. */
export const THE_OWNER = "The Owner";
/** What stands in the template's greeting for such a letter: "Dear Owner,". */
export const OWNER_GREETING = "Owner";
/** Why a letter was set aside when the batch it was prepared in was not gone ahead with. Its house may be written to again. */
export const BATCH_SET_ASIDE = "batch_set_aside";
export const PRIVACY_NOTE = "The privacy wording has not been supplied. This letter carries a placeholder in its place and cannot be posted for real until the wording is agreed.";

export interface LetterDraft { owner_name: string | null; owner_address: string | null; body: string }

const linesOf = (address: string): string[] => address.split("\n").map((l) => l.trim()).filter(Boolean);
const sha256 = (buffer: Buffer): string => createHash("sha256").update(buffer).digest("hex");

/** The letter as it would be printed, with the wording in force (or the marked placeholder when there is none). */
export function renderLetter(letter: LetterDraft, privacy: string | null) {
  return renderLetterPdf({
    recipient: [letter.owner_name ?? NAME_PLACEHOLDER, ...(letter.owner_address ? linesOf(letter.owner_address) : ["[the owner's address, from the title]"])],
    body: letter.body,
    footer: privacy ?? PRIVACY_PLACEHOLDER,
  });
}

/**
 * The checks every letter must pass before it can wait for a yes or be posted. Returns what is wrong, in plain
 * words. Empty: it passes. (Whether the privacy wording has been supplied is checked apart from these, because
 * a letter may be drafted and approved in dry run without it.)
 */
export function lintLetter(letter: LetterDraft, privacy: string | null, sender: string | null = null): string[] {
  const problems: string[] = [];
  const body = (letter.body ?? "").trim();
  if (!letter.owner_name?.trim()) problems.push("it has no owner's name: type it in from the title");
  else if (letter.owner_name.length > 120) problems.push("the owner's name is longer than 120 characters");
  if (!letter.owner_address?.trim()) problems.push("it has no address to post to: type it in from the title");
  else {
    const lines = linesOf(letter.owner_address);
    if (lines.length < 2 || lines.length > 7) problems.push("the address must be between 2 and 7 lines");
    else if (lines.some((l) => l.length > 80)) problems.push("a line of the address is longer than 80 characters");
    // Letters are posted within the United Kingdom only, for now.
    else if (!POSTCODE.test((lines.at(-1) as string).toUpperCase().replace(/\s+/g, " "))) problems.push("the last line of the address must be a UK postcode");
  }
  if (!body) problems.push("the letter is empty");
  if (body.length > MAX_BODY) problems.push(`the letter is longer than ${MAX_BODY} characters`);
  if (hasPlaceholder(body)) problems.push("it still has a part in [square brackets] to fill in or take out");
  // The closing says who the letter is from. It is fixed: a letter from which it has been changed or cut is refused.
  if (body && sender !== null && !hasLetterClosing(body, sender)) problems.push(`the closing is fixed and must stay as it was: "Yours sincerely," then ${sender}, with at most your contact line under the name`);
  if (body) {
    const page = renderLetter({ ...letter, body }, privacy);
    if (!page.fits) problems.push("it is too long for one page");
    if (page.unprintable.length > 0) problems.push(`it has characters that cannot be printed (${page.unprintable.slice(0, 5).join(" ")})`);
  }
  return problems;
}

export interface LetterView {
  id: string;
  propertyId: string;
  status: string;
  /** From the title, typed in by a person. There is no other way to reach the owner: post only. */
  ownerName: string | null;
  ownerAddress: string | null;
  titleNumber: string | null;
  body: string;
  problems: string[];
  /** Things to know that do not stop it in dry run (the privacy wording is a placeholder). */
  notes: string[];
  /** The hash of exactly what a yes would post. null while it cannot wait for one. Send it back with the decision. */
  payloadHash: string | null;
  /** The hash of the PDF that waits, or was approved. */
  pdfSha256: string | null;
  createdAt: string;
  updatedAt: string;
  sentAt: string | null;
  provider: string | null;
  providerReference: string | null;
  costPence: number | null;
  reason: string | null;
  note: string | null;
  /** True when the client's setting drafted it, not a person. */
  auto: boolean;
  /** When it will be posted without asking, unless it is stopped first. null: it will not. */
  sendsAt: string | null;
  /** true: addressed to "The Owner" at the house's own address. No title was looked up and no name is held. */
  toTheOwner: boolean;
  /** The batch it was prepared in, when it was prepared with others. */
  batchId: string | null;
}

export const payloadOf = (row: Row): { letter_id: string; property_id: string; owner_name: string; owner_address: string; body: string; pdf_sha256: string } | null =>
  row.owner_name && row.owner_address && row.pdf_sha256
    ? { letter_id: row.property_letter_id, property_id: row.property_id, owner_name: row.owner_name, owner_address: row.owner_address, body: row.body, pdf_sha256: row.pdf_sha256 }
    : null;

export function viewLetter(row: Row, privacySupplied: boolean): LetterView {
  const payload = payloadOf(row);
  const open = ["draft", "scheduled", "waiting", "approved", "approved_not_sent"].includes(row.status);
  return {
    id: row.property_letter_id, propertyId: row.property_id, status: API_STATUS[row.status as Status] ?? row.status,
    ownerName: row.owner_name ?? null, ownerAddress: row.owner_address ?? null, titleNumber: row.title_number ?? null,
    body: row.body, problems: (row.problems as string[] | null) ?? [], notes: open && !privacySupplied ? [PRIVACY_NOTE] : [],
    payloadHash: payload ? hashPayload(payload) : null, pdfSha256: row.pdf_sha256 ?? null,
    createdAt: (row.created_at as Date).toISOString(), updatedAt: (row.updated_at as Date).toISOString(),
    sentAt: row.sent_at ? (row.sent_at as Date).toISOString() : null,
    provider: row.provider ?? null, providerReference: row.provider_reference ?? null, costPence: row.cost_pence === null || row.cost_pence === undefined ? null : Number(row.cost_pence),
    reason: row.status === "sent" ? null : (row.not_sent_reason ?? row.failure ?? null),
    note: row.status === "approved_not_sent" ? DRY_RUN_LETTER_NOTE : null,
    auto: row.auto === true, sendsAt: row.status === "scheduled" && row.auto_send_at ? (row.auto_send_at as Date).toISOString() : null,
    toTheOwner: row.to_the_owner === true, batchId: row.batch_id ?? null,
  };
}

/** Why the owner of this house may not be written to now, or null. */
export async function blockedReason(tx: Tx, propertyId: string, ownerAddress: string | null): Promise<string | null> {
  const p = (await tx.query("select business_id, market, address, postcode, on_list from properties where property_id = $1", [propertyId])).rows[0];
  if (!p) return "not_found";
  if (p.market !== "off") return "on_the_market";
  // A lead the newest list no longer names: kept, and nobody is written to about it.
  if (p.on_list === false) return "off_the_list";
  if ((await latestDecision(tx, propertyId))?.decision === "pass") return "house_passed";
  const keys = [postalKey(`${p.address} ${p.postcode}`), ...(ownerAddress ? [postalKey(ownerAddress)] : [])];
  const suppressed = await tx.query(
    "select 1 from suppressions where (business_id is null or business_id = $1) and kind = 'postal_address' and value_key = any ($2::text[]) limit 1", [p.business_id, keys]);
  return suppressed.rows.length > 0 ? "suppressed" : null;
}

const VOID_SUMMARY: Record<string, string> = {
  payload_changed: "A letter was changed after it was shown, so its approval is void",
};
const voidFor = (tx: Tx, tenantId: string, approvalId: string | null, reason: string, now: Date) =>
  voidApproval(tx, { tenantId, approvalId, reason, actionType: LETTER_ACTION, now, summary: VOID_SUMMARY[reason] ?? "A letter had its approval withdrawn" });

/** Set aside every open letter for a house (the client passed on it). Inside the caller's transaction. */
export async function setAsideLetters(tx: Tx, tenantId: string, propertyId: string, reason: string, now: Date): Promise<number> {
  const open = (await tx.query("select property_letter_id, approval_id from property_letters where property_id = $1 and status in ('draft', 'scheduled', 'waiting', 'approved') for update", [propertyId])).rows;
  for (const o of open) {
    await voidFor(tx, tenantId, o.approval_id, reason, now);
    await tx.query("update property_letters set status = 'not_sent', auto_send_at = null, not_sent_reason = $2, updated_at = $3 where property_letter_id = $1", [o.property_letter_id, reason, now]);
  }
  return open.length;
}

/**
 * Set aside every letter of a batch that has not gone (the client said not to go ahead with the batch). Any yes or
 * wait for one is withdrawn. The reason says the house was never refused a letter, so it may be written to again.
 */
export async function setAsideBatchLetters(tx: Tx, tenantId: string, batchId: string, now: Date): Promise<number> {
  const open = (await tx.query("select property_letter_id, approval_id from property_letters where batch_id = $1 and status in ('draft', 'scheduled', 'waiting', 'approved', 'approved_not_sent') for update", [batchId])).rows;
  for (const o of open) {
    await voidFor(tx, tenantId, o.approval_id, BATCH_SET_ASIDE, now);
    await tx.query("update property_letters set status = 'not_sent', auto_send_at = null, not_sent_reason = $2, updated_at = $3 where property_letter_id = $1", [o.property_letter_id, BATCH_SET_ASIDE, now]);
  }
  return open.length;
}

// ---- the post connector (live mode only) ------------------------------------------------

/**
 * The connector for `property.post_letter` in LIVE mode. It hands the post provider exactly the PDF that was
 * approved, once, and only on a yes that was given in live mode with the privacy wording in place. In dry run this
 * connector is not built at all. With no provider it refuses: there is nothing to post with.
 */
export function createPostConnector(options: { db: Db; post: PostProvider | null; now?: () => Date; log?: (line: string) => void }): Connector {
  const clock = options.now ?? (() => new Date());
  const log = options.log ?? ((line: string) => console.error(line));
  return {
    async execute(call: ConnectorCall): Promise<ConnectorResult> {
      if (!options.post) throw new ControlError("post_not_connected", "no post provider is connected");
      const payload = call.payload as NonNullable<ReturnType<typeof payloadOf>>;
      const auto = call.actionType === AUTO_LETTER_ACTION;
      const kept: { pdf: Buffer | null } = { pdf: null };
      const claimed = await options.db.tx(call.tenantId, async (tx) => {
        const row = (await tx.query("select * from property_letters where property_letter_id = $1 and property_id = $2 and business_id = $3 for update", [payload.letter_id, payload.property_id, call.businessId])).rows[0];
        if (!row) return "no_such_letter";
        if (auto) {
          // On the client's standing instruction: only what the setting itself drafted, and only once its wait is over.
          if (row.status !== "scheduled" || row.auto !== true || !row.auto_send_at) return "already_handled";
          if ((row.auto_send_at as Date).getTime() > clock().getTime()) return "not_due";
        } else {
          if (row.status !== "approved") return "already_handled";
          if (row.approved_mode !== "live") return "approved_in_dry_run";
        }
        if (hashPayload(payloadOf(row)) !== hashPayload(payload) || !row.pdf || sha256(row.pdf as Buffer) !== payload.pdf_sha256) return "letter_changed";
        // No letter leaves with the placeholder in it, and none with wording other than the wording in force.
        const privacy = await privacyWording(tx, call.businessId);
        if (!privacy) return "privacy_wording_missing";
        if (sha256(renderLetter(row, privacy).pdf) !== payload.pdf_sha256) return "letter_changed";
        if (lintLetter(row, privacy, await clientName(tx)).length > 0) return "fails_checks";
        const blocked = await blockedReason(tx, payload.property_id, payload.owner_address);
        if (blocked) {
          await tx.query("update property_letters set status = 'not_sent', auto_send_at = null, not_sent_reason = $2, updated_at = $3 where property_letter_id = $1", [payload.letter_id, blocked, clock()]);
          return blocked;
        }
        await tx.query("update property_letters set status = 'sending', auto_send_at = null, approved_mode = case when $3 then 'live' else approved_mode end, updated_at = $2 where property_letter_id = $1", [payload.letter_id, clock(), auto]);
        kept.pdf = row.pdf as Buffer;
        return null;
      });
      const pdf = kept.pdf;
      // A fixed code only: an error's own words could carry the name or the address.
      if (claimed || !pdf) throw new ControlError(claimed ?? "letter_changed", `the letter was not posted: ${claimed}`);
      let posted: { reference: string; costPence: number };
      try {
        posted = await options.post.post({ pdf, recipientName: payload.owner_name, recipientAddress: linesOf(payload.owner_address), idempotencyKey: call.actionKey });
      } catch (err) {
        // Once the provider has been handed the letter there is no knowing whether it went. Never tried again.
        const code = err instanceof ControlError && /^[a-z0-9_]{1,40}$/.test(err.code) ? err.code : "unknown";
        await options.db.tx(call.tenantId, (tx) => tx.query("update property_letters set status = 'failed', failure = $2, updated_at = $3 where property_letter_id = $1", [payload.letter_id, `post_failed:${code}`, clock()]));
        log(`letter failed to post: post_failed ${code} (not tried again: it may have gone)`);
        throw new ControlError("post_failed", `the post provider did not accept the letter (${code})`);
      }
      const sentAt = clock();
      await options.db.tx(call.tenantId, (tx) => tx.query(
        "update property_letters set status = 'sent', provider = $2, provider_reference = $3, cost_pence = $4, sent_at = $5, failure = null, not_sent_reason = null, updated_at = $5 where property_letter_id = $1",
        [payload.letter_id, options.post?.name ?? null, posted.reference, Math.round(posted.costPence), sentAt]));
      return { reference: posted.reference, output: { letter_id: payload.letter_id, cost_pence: Math.round(posted.costPence) } };
    },
    async readBack(_call: ConnectorCall, result: ConnectorResult): Promise<ReadBackResult> {
      if (!options.post?.holds) return { verified: false };
      return { verified: await options.post.holds(result.reference) };
    },
  };
}

// ---- the service the runtime uses --------------------------------------------------------

type Made = Answer<{ letter: LetterView; held: string | null }>;
type Decided = Answer<{ result: { status: string; reason?: string; note?: string } }>;
const ALLOWED = new Set(["ownerName", "ownerAddress", "titleNumber", "body"]);
/** What a new draft may also carry: that it is to go to "The Owner" at the house's own address. */
const TO_THE_OWNER = "toTheOwner";

/** The owner's name and address as a person typed them: together or not at all, the address as lines. */
function checkTitle(b: { ownerName?: unknown; ownerAddress?: unknown; titleNumber?: unknown }): { ok: true; name?: string; address?: string; title?: string | null } | { ok: false; reason: string } {
  const out: { ok: true; name?: string; address?: string; title?: string | null } = { ok: true };
  if ((b.ownerName === undefined) !== (b.ownerAddress === undefined)) return { ok: false, reason: "give the owner's name and address together" };
  if (b.ownerName !== undefined) {
    if (typeof b.ownerName !== "string" || !b.ownerName.trim() || b.ownerName.trim().length > 120) return { ok: false, reason: "the owner's name must be text of 1 to 120 characters" };
    const address = Array.isArray(b.ownerAddress) && b.ownerAddress.every((l) => typeof l === "string") ? (b.ownerAddress as string[]).join("\n") : b.ownerAddress;
    if (typeof address !== "string" || !address.trim() || address.length > 600) return { ok: false, reason: "the owner's address must be text, one line per line, of at most 600 characters" };
    out.name = b.ownerName.trim().replace(/\s+/g, " ");
    out.address = linesOf(address.replace(/\r\n/g, "\n")).join("\n");
    if (out.address.length < 5) return { ok: false, reason: "the owner's address is too short" };
  }
  if (b.titleNumber !== undefined) {
    if (b.titleNumber !== null && (typeof b.titleNumber !== "string" || !/^[A-Za-z0-9 ]{1,30}$/.test(b.titleNumber.trim()))) return { ok: false, reason: "the title number must be letters and digits, at most 30" };
    out.title = b.titleNumber === null ? null : b.titleNumber.trim().toUpperCase();
  }
  return out;
}

export function createLetters(deps: PropertyDeps) {
  const { db, tenantId } = deps;
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.tx(tenantId, fn);
  const load = (t: Tx, id: string) => t.query("select * from property_letters where property_letter_id = $1", [id]).then((r) => r.rows[0] as Row | undefined);
  const event = (t: Tx, businessId: string, reasonCode: string, summary: string) => roomEvent(t, { tenantId, businessId, reasonCode, summary, now: deps.clock() });
  /** A post provider is held only in live mode. */
  const post = deps.mode === "live" ? deps.post : null;

  async function sync(): Promise<void> {
    const now = deps.clock();
    await tx((t) => t.query(
      `update property_letters l
          set status = case when a.status = 'rejected' then 'not_sent'
                            when a.status = 'approved' and a.consumed_at is null and a.expires_at > $1 then 'approved'
                            else 'draft' end,
              not_sent_reason = case when a.status = 'rejected' then 'you_said_do_not_send' else l.not_sent_reason end,
              approval_id = case when a.status = 'rejected' or (a.status = 'approved' and a.consumed_at is null and a.expires_at > $1) then l.approval_id else null end,
              decided_at = coalesce(l.decided_at, a.decided_at), updated_at = $1
         from approvals a
        where a.approval_id = l.approval_id and l.status in ('waiting', 'approved')
          and (a.status in ('rejected', 'expired', 'voided') or a.expires_at <= $1
               or (a.consumed_at is not null and exists (select 1 from actions x where x.approval_id = a.approval_id and x.status = 'failed'))
               or (l.status = 'waiting' and a.status = 'approved'))`,
      [now]));
  }

  /** Why a draft cannot wait for a yes just now, or null. */
  async function heldReason(t: Tx, row: Row, privacy: string | null): Promise<string | null> {
    if (!row.owner_name || !row.owner_address) return "no_title_details";
    if (lintLetter(row, privacy, await clientName(t)).length > 0) return "fails_checks";
    const blocked = await blockedReason(t, row.property_id, row.owner_address);
    if (blocked) return blocked;
    // In live mode nothing waits for a yes while the privacy wording is the placeholder.
    return deps.mode === "live" && !privacy ? "privacy_wording_missing" : null;
  }

  /** Make the PDF, keep it, and put the letter to the gateway to wait for the client's yes on exactly that file. */
  async function propose(id: string): Promise<{ status: Status; held: string | null }> {
    const ready = await tx(async (t) => {
      const row = (await t.query("select * from property_letters where property_letter_id = $1 for update", [id])).rows[0];
      if (!row) return { status: "not_sent" as Status, held: "not_found" };
      if (row.status !== "draft") return { status: row.status as Status, held: null };
      const privacy = await privacyWording(t, row.business_id);
      const held = await heldReason(t, row, privacy);
      if (held) return { status: "draft" as Status, held };
      if (Math.min(await readRung(t, row.business_id, LETTER_ACTION), postLetterAction.maxRung) < 2) return { status: "draft" as Status, held: "recommend_only" };
      const page = renderLetter(row, privacy);
      const hash = sha256(page.pdf);
      await t.query("update property_letters set pdf = $2, pdf_sha256 = $3 where property_letter_id = $1", [id, page.pdf, hash]);
      return { row: { ...row, pdf: page.pdf, pdf_sha256: hash } };
    });
    if (!("row" in ready)) return ready;
    const { row } = ready;
    const result = await deps.gateway.submit({
      tenantId, businessId: row.business_id, department: DEPARTMENT, actionType: LETTER_ACTION,
      actionKey: `property-letter:${id}:${randomUUID()}`, payload: payloadOf(row),
      // A fixed line: the reasoning is shown in the house, which carries no name or address.
      reason: "Letter to the owner of a house",
    });
    deps.changed();
    if (result.outcome === "waiting_approval") {
      await tx((t) => t.query("update property_letters set status = 'waiting', approval_id = $2, approved_mode = null, updated_at = $3 where property_letter_id = $1 and status = 'draft'", [id, result.approvalId, deps.clock()]));
      return { status: "waiting", held: null };
    }
    if (result.outcome === "refused") return { status: "draft", held: result.reason };
    return { status: "draft", held: "recommend_only" };
  }

  const viewOf = async (id: string, held: string | null): Promise<Made> => {
    const found = await tx(async (t) => {
      const row = await load(t, id);
      return row ? { row, privacy: await privacyWording(t, row.business_id) } : null;
    });
    return found ? { status: 200, letter: viewLetter(found.row, found.privacy !== null), held } : { status: 404 };
  };

  /**
   * Draft a letter for a house that is not on the market, from its template. Replaces an open one for the same house.
   * With `toTheOwner: true` it is addressed to "The Owner" at the house's own address: no title, no name.
   * `batch` is given only by the code that prepares letters together (property/batches.ts), never by a request.
   */
  async function create(propertyId: string, body: unknown, batch: { batchId: string } | null = null): Promise<Made> {
    const b = (body ?? {}) as Record<string, unknown>;
    // Individuals are written to by post only: a request that carries anything else is refused, not quietly trimmed.
    const extra = Object.keys(b).filter((k) => (!ALLOWED.has(k) && k !== TO_THE_OWNER) || k === "body");
    if (extra.length > 0) return { status: 422, reason: `a letter takes the owner's name, address and title number and nothing else (post only): ${extra.slice(0, 3).join(", ")}` };
    if (b[TO_THE_OWNER] !== undefined && typeof b[TO_THE_OWNER] !== "boolean") return { status: 422, reason: "toTheOwner must be true or false" };
    const toTheOwner = b[TO_THE_OWNER] === true;
    // "The Owner" is instead of a name from the title, never beside one.
    if (toTheOwner && (b.ownerName !== undefined || b.ownerAddress !== undefined || b.titleNumber !== undefined)) return { status: 422, reason: "a letter to The Owner goes to the house's own address: it takes no name, address or title number" };
    const title = checkTitle(b);
    if (!title.ok) return { status: 422, reason: title.reason };
    if (!isUuid(propertyId)) return { status: 404 };
    const actor = await deps.actor();
    if (!mayPrepare(actor)) return { status: 403, reason: "not_permitted" };
    const now = deps.clock();
    const id = randomUUID();
    try {
      const made = await tx(async (t): Promise<Answer<{ ok: true }>> => {
        const house = (await t.query("select * from properties where property_id = $1 for update", [propertyId])).rows[0];
        if (!house) return { status: 404 };
        if (house.market !== "off") return { status: 409, reason: "on_the_market" };
        if (house.on_list === false) return { status: 409, reason: "off_the_list" };
        if ((await latestDecision(t, propertyId))?.decision === "pass") return { status: 409, reason: "house_passed" };
        const signer = await clientName(t);
        if (!signer) return { status: 409, reason: "no_client" };
        // To "The Owner": the house's own address, as the list gives it. A house whose number is not known cannot be posted to.
        if (toTheOwner && (house.lead as { num?: unknown } | null)?.num === "") return { status: 409, reason: "no_house_number" };
        const to = toTheOwner ? { name: THE_OWNER, address: `${house.address}\n${house.postcode}` } : { name: title.name ?? null, address: title.address ?? null };
        await lock(t, "property-letters", propertyId);
        const old = (await t.query("select property_letter_id, approval_id from property_letters where property_id = $1 and status in ('draft', 'scheduled', 'waiting', 'approved')", [propertyId])).rows;
        for (const o of old) {
          await voidFor(t, tenantId, o.approval_id, "replaced", now);
          await t.query("update property_letters set status = 'not_sent', auto_send_at = null, not_sent_reason = 'replaced_by_a_newer_draft', updated_at = $2 where property_letter_id = $1", [o.property_letter_id, now]);
        }
        // The client's own wording if they have saved any, checked again now; then the closing, which is not theirs to change.
        const stored = await templateForDraft(t, house.business_id, "letter");
        if (!stored.ok) return { status: 409, reason: "template_not_valid" };
        const draft: LetterDraft = { owner_name: to.name, owner_address: to.address, body: buildLetter(stored.template, { ownerName: toTheOwner ? OWNER_GREETING : to.name, address: house.address, postcode: house.postcode, clientName: signer, contact: stored.contact }) };
        await t.query(
          `insert into property_letters (property_letter_id, tenant_id, business_id, property_id, owner_name, owner_address, title_number, title_entered_by, body, problems, status, created_by, created_at, updated_at, to_the_owner, batch_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, 'draft', $11, $12, $12, $13, $14)`,
          [id, tenantId, house.business_id, propertyId, draft.owner_name, draft.owner_address, title.title ?? null, draft.owner_name ? actor.memberId : null, draft.body,
           JSON.stringify(lintLetter(draft, await privacyWording(t, house.business_id), signer)), actor.memberId, now, toTheOwner, batch?.batchId ?? null]);
        await event(t, house.business_id, "letter_drafted", "A letter to the owner of a house was drafted");
        return { status: 200, ok: true };
      });
      if (made.status !== 200) return made;
    } catch (err) {
      if (isUniqueViolation(err)) return { status: 409, reason: "already_open" };
      throw err;
    }
    deps.changed();
    const proposed = await propose(id);
    return viewOf(id, proposed.held);
  }

  /** Change the words, or type in the owner's name and address from the title. Any change voids a yes. */
  async function edit(id: string, body: unknown): Promise<Made> {
    if (!isUuid(id)) return { status: 404 };
    const b = (body ?? {}) as Record<string, unknown>;
    const extra = Object.keys(b).filter((k) => !ALLOWED.has(k));
    if (extra.length > 0) return { status: 422, reason: `a letter takes the owner's name, address, title number and the words, and nothing else (post only): ${extra.slice(0, 3).join(", ")}` };
    if (b.body !== undefined && (typeof b.body !== "string" || !b.body.trim() || b.body.length > MAX_BODY)) return { status: 422, reason: `body must be text of 1 to ${MAX_BODY} characters` };
    const title = checkTitle(b);
    if (!title.ok) return { status: 422, reason: title.reason };
    const actor = await deps.actor();
    if (!mayPrepare(actor)) return { status: 403, reason: "not_permitted" };
    await sync();
    const now = deps.clock();
    const done = await tx(async (t): Promise<Answer<{ changed: boolean }>> => {
      const row = (await t.query("select * from property_letters where property_letter_id = $1 for update", [id])).rows[0];
      if (!row) return { status: 404 };
      const name = title.name ?? (row.owner_name as string | null);
      let words = typeof b.body === "string" ? b.body.replace(/\r\n/g, "\n").trim() : (row.body as string);
      // The name goes into the greeting where the template left room for it.
      if (name) words = words.split(NAME_PLACEHOLDER).join(name);
      const next = {
        owner_name: name, owner_address: title.address ?? (row.owner_address as string | null),
        title_number: title.title === undefined ? (row.title_number as string | null) : title.title, body: words,
      };
      const payloadChanged = next.owner_name !== row.owner_name || next.owner_address !== row.owner_address || next.body !== row.body;
      const changed = payloadChanged || next.title_number !== row.title_number;
      if (!changed) return { status: 200, changed: false };
      if (!["draft", "scheduled", "waiting", "approved", "approved_not_sent"].includes(row.status)) return { status: 409, reason: row.status === "sent" || row.status === "sending" ? "already_sent" : `cannot_change_${row.status}` };
      if (payloadChanged) await voidFor(t, tenantId, row.approval_id, "payload_changed", now);
      const titleChanged = next.owner_name !== row.owner_name || next.owner_address !== row.owner_address;
      await t.query(
        `update property_letters set owner_name = $2, owner_address = $3, title_number = $4, title_entered_by = $5, body = $6, problems = $7::jsonb, updated_at = $8,
                to_the_owner = to_the_owner and not $10,
                status = case when $9 then 'draft' else status end, auto_send_at = case when $9 then null else auto_send_at end, approval_id = case when $9 then null else approval_id end,
                approved_mode = case when $9 then null else approved_mode end, not_sent_reason = case when $9 then null else not_sent_reason end,
                pdf = case when $9 then null else pdf end, pdf_sha256 = case when $9 then null else pdf_sha256 end
          where property_letter_id = $1`,
        [id, next.owner_name, next.owner_address, next.title_number, next.owner_name ? (titleChanged ? actor.memberId : row.title_entered_by) : null, next.body,
         JSON.stringify(lintLetter(next, await privacyWording(t, row.business_id), await clientName(t))), now, payloadChanged, titleChanged]);
      await event(t, row.business_id, "letter_edited", "A letter to the owner of a house was edited");
      return { status: 200, changed: payloadChanged };
    });
    if (done.status !== 200) return done;
    const proposed = done.changed ? await propose(id) : null;
    deps.changed();
    if (proposed) return viewOf(id, proposed.held);
    const held = await tx(async (t) => {
      const row = await load(t, id);
      return row?.status === "draft" ? heldReason(t, row, await privacyWording(t, row.business_id)) : null;
    });
    return viewOf(id, held);
  }

  async function closeAsDryRun(row: Row): Promise<Decided> {
    const now = deps.clock();
    await tx(async (t) => {
      if (row.approval_id) await closeDryRunApproval(t, row.approval_id, now);
      await t.query("update property_letters set status = 'approved_not_sent', approved_mode = 'dry_run', not_sent_reason = 'dry_run', decided_at = coalesce(decided_at, $2), updated_at = $2 where property_letter_id = $1 and status in ('waiting', 'approved')", [row.property_letter_id, now]);
      await event(t, row.business_id, "dry_run", "A yes to a letter was recorded in dry run: nothing was posted");
    });
    deps.changed();
    return { status: 200, result: { status: API_STATUS.approved_not_sent, reason: "dry_run", note: DRY_RUN_LETTER_NOTE } };
  }

  /** Back to a draft, with its yes or its wait withdrawn, and put to wait again if it can be. */
  async function backToDraft(row: Row, reason: string): Promise<{ status: Status; held: string | null }> {
    const now = deps.clock();
    await tx(async (t) => {
      await voidFor(t, tenantId, row.approval_id, reason, now);
      await t.query("update property_letters set status = 'draft', auto_send_at = null, approval_id = null, approved_mode = null, not_sent_reason = null, pdf = null, pdf_sha256 = null, updated_at = $2 where property_letter_id = $1 and status in ('scheduled', 'waiting', 'approved', 'approved_not_sent')", [row.property_letter_id, now]);
    });
    return propose(row.property_letter_id);
  }

  /** "Post it" or "Don't", from the card. A yes carries the hash of what was shown, and is the client's alone. */
  async function decide(id: string, body: unknown): Promise<Decided> {
    const { decision, payloadHash } = (body ?? {}) as { decision?: unknown; payloadHash?: unknown };
    if (decision !== "send" && decision !== "dont_send") return { status: 422, reason: "decision must be send or dont_send" };
    if (decision === "send" && typeof payloadHash !== "string") return { status: 422, reason: "payloadHash is needed with send: the hash of what you were shown" };
    if (!isUuid(id)) return { status: 404 };
    const actor = await deps.actor();
    await sync();
    let row = await tx((t) => load(t, id));
    if (!row) return { status: 404 };
    const now = deps.clock();
    if (!mayApprove(actor)) {
      await tx((t) => emitEvent(t, {
        tenantId, businessId: row?.business_id, department: DEPARTMENT, approvalId: row?.approval_id ?? null, actionType: LETTER_ACTION, now,
        type: "answer_refused", reasonCode: "wrong_account", summary: "An answer from an account that may not approve was ignored",
      }));
      return { status: 409, reason: "wrong_account" };
    }
    const say = (status: Status, reason?: string | null): Decided => ({ status: 200, result: reason ? { status: API_STATUS[status], reason } : { status: API_STATUS[status] } });

    if (decision === "dont_send") {
      if (row.status === "sent" || row.status === "sending") return { status: 409, reason: "already_sent" };
      if (row.status === "failed") return { status: 409, reason: "already_tried" };
      if (row.status === "not_sent") return say("not_sent", row.not_sent_reason);
      if (row.status === "waiting" && row.approval_id) await decideApproval(db, { tenantId, approvalId: row.approval_id, memberId: actor.memberId, decision: "reject", channel: "app" }, { now });
      await tx(async (t) => {
        await voidFor(t, tenantId, row?.approval_id ?? null, "not_sent_by_client", now);
        await t.query("update property_letters set status = 'not_sent', auto_send_at = null, not_sent_reason = 'you_said_do_not_send', decided_at = $2, updated_at = $2 where property_letter_id = $1 and status in ('draft', 'scheduled', 'waiting', 'approved', 'approved_not_sent')", [id, now]);
        await event(t, row?.business_id, "letter_not_sent", "A letter was marked not to post");
      });
      deps.changed();
      return say("not_sent", "you_said_do_not_send");
    }

    // send
    if (row.status === "sent") return { status: 409, reason: "already_sent" };
    if (row.status === "sending") return { status: 409, reason: "already_sending" };
    if (row.status === "failed") return { status: 409, reason: "already_tried" };
    if (row.status === "not_sent") return { status: 409, reason: row.not_sent_reason ?? "not_sent" };
    if (!row.owner_name || !row.owner_address) return { status: 409, reason: "no_title_details" };
    if (row.status === "scheduled") {
      // "Send" on one that was going to go by itself: it is the client's own yes now, by the ordinary path.
      await backToDraft(row, "sent_by_hand");
      row = await tx((t) => load(t, id));
      if (!row) return { status: 404 };
    }
    // Everything that would stop it waiting is looked at again now, with the wording as it stands at this moment.
    const state = await tx(async (t) => {
      const privacy = await privacyWording(t, row?.business_id);
      return { privacy, held: await heldReason(t, row, privacy) };
    });
    if (state.held) {
      if (row.status !== "draft") await backToDraft(row, "no_longer_allowed");
      deps.changed();
      return { status: 409, reason: state.held };
    }
    const payload = payloadOf(row);
    if (row.status === "draft" || !payload) {
      const proposed = await propose(id);
      if (proposed.status !== "waiting") return { status: 409, reason: proposed.held ?? "not_sent" };
      row = await tx((t) => load(t, id));
      if (!row) return { status: 404 };
    }
    // What waits must still be what would be printed: the same words, the same small print, the same file.
    if (sha256(renderLetter(row, state.privacy).pdf) !== row.pdf_sha256) {
      await backToDraft(row, "payload_changed");
      deps.changed();
      return { status: 409, reason: "payload_mismatch" };
    }
    if (hashPayload(payloadOf(row)) !== payloadHash) return { status: 409, reason: "payload_mismatch" };

    if (row.status === "approved_not_sent") {
      // Its yes was given in dry run and is spent. In live mode, pressing the button now is a NEW yes, through the gateway again.
      if (deps.mode === "dry_run") return { status: 200, result: { status: API_STATUS.approved_not_sent, reason: "dry_run", note: DRY_RUN_LETTER_NOTE } };
      const again = await backToDraft(row, "approved_in_dry_run");
      if (again.status !== "waiting") return { status: 409, reason: again.held ?? "not_sent" };
      row = await tx((t) => load(t, id));
      if (!row) return { status: 404 };
      if (hashPayload(payloadOf(row)) !== payloadHash) return { status: 409, reason: "payload_mismatch" };
    }
    if (row.status === "waiting") {
      // The mode the yes is given in is written down before the yes is: only a yes given while live can ever post.
      await tx((t) => t.query("update property_letters set approved_mode = $2 where property_letter_id = $1 and status = 'waiting'", [id, deps.mode]));
      const decided = await decideApproval(db, { tenantId, approvalId: row.approval_id, memberId: actor.memberId, decision: "approve", payloadHash, channel: "app" }, { now });
      if (decided.outcome !== "approved") {
        await sync();
        deps.changed();
        return { status: 409, reason: "reason" in decided ? decided.reason : "refused" };
      }
      await tx((t) => t.query("update property_letters set status = 'approved', decided_at = $2, updated_at = $2 where property_letter_id = $1 and status = 'waiting'", [id, now]));
      deps.changed();
      row = await tx((t) => load(t, id));
      if (!row) return { status: 404 };
    }
    if (deps.mode === "dry_run" || row.approved_mode !== "live") return closeAsDryRun(row);
    // Live, with nothing to post it with (as things stand: no provider has been chosen). It stops here.
    if (!post) return say("approved", "post_not_connected");
    if (!row.approval_id) return { status: 409, reason: "not_approved" };
    const done = await deps.gateway.executeApproval({ tenantId, approvalId: row.approval_id });
    deps.changed();
    if (done.outcome === "refused") {
      if (["expired", "payload_changed", "not_approved", "already_used", "not_found"].includes(done.reason)) await sync();
      return say("approved", done.reason);
    }
    const after = (await tx((t) => load(t, id))) ?? row;
    if (done.outcome === "execution_failed" && after.status === "approved") {
      // Refused before anything was handed to the provider: that yes was spent on the try, so it waits for a new one.
      const again = await backToDraft(after, "not_posted");
      return say(again.status, "not_posted");
    }
    return say(after.status as Status, done.outcome === "execution_failed" ? (after.not_sent_reason ?? after.failure ?? "not_sent") : null);
  }

  /** As for emails: the general approvals route can answer the approval it names, and never turns a spent one into a new yes. */
  async function decideByApproval(approvalId: string, decision: "approve" | "reject", payloadHash: string | undefined): Promise<Decided | null> {
    const found = await tx(async (t) => ({
      id: (await t.query("select property_letter_id from property_letters where approval_id = $1", [approvalId])).rows[0]?.property_letter_id as string | undefined,
      approval: (await t.query("select status, consumed_at, payload_hash from approvals where approval_id = $1", [approvalId])).rows[0],
    }));
    if (!found.id || !found.approval) return null;
    if (found.approval.consumed_at !== null) return { status: 409, reason: "already_used" };
    if (found.approval.status !== "pending" && found.approval.status !== "approved") return { status: 409, reason: `already_${found.approval.status}` };
    return decide(found.id, decision === "approve" ? { decision: "send", payloadHash: payloadHash ?? found.approval.payload_hash } : { decision: "dont_send" });
  }

  /** The letters of one house (or of every house), newest first. */
  async function list(t: Tx, propertyId: string | null, privacySupplied: boolean): Promise<LetterView[]> {
    const rows = (await t.query(
      "select * from property_letters where ($1::uuid is null or property_id = $1) order by created_at desc, property_letter_id limit 2000", [propertyId])).rows;
    return rows.map((r) => viewLetter(r, privacySupplied));
  }

  /** The letter as a PDF: the file that waits or was approved, or, for a draft, how it would look now. Personal data. */
  async function pdf(id: string): Promise<{ status: 200; pdf: Buffer } | { status: 404 }> {
    if (!isUuid(id)) return { status: 404 };
    return tx(async (t) => {
      const row = await load(t, id);
      if (!row) return { status: 404 as const };
      if (row.pdf) return { status: 200 as const, pdf: row.pdf as Buffer };
      return { status: 200 as const, pdf: renderLetter(row, await privacyWording(t, row.business_id)).pdf };
    });
  }

  return { create, edit, decide, decideByApproval, list, pdf, sync, propose, postConnected: post !== null };
}

export type Letters = ReturnType<typeof createLetters>;
