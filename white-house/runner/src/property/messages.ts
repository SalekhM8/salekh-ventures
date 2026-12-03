import { randomUUID } from "node:crypto";
import { agentEmailAction, autoAgentEmailAction } from "../control/action-types.js";
import { decideApproval } from "../control/approvals.js";
import { readRung } from "../control/config.js";
import type { Connector, ConnectorCall, ConnectorResult, ReadBackResult } from "../control/connectors/connector.js";
import { MailboxLoginError, MailboxUnreachableError, type Mailbox } from "../control/connectors/mailbox.js";
import { isUniqueViolation, isUuid, lock, type Db, type Tx } from "../control/db.js";
import { ControlError } from "../control/errors.js";
import { emitEvent } from "../control/events.js";
import { hashPayload } from "../control/hash.js";
import {
  API_STATUS, checkRecipient, clientName, closeDryRunApproval, DEPARTMENT, DRY_RUN_NOTE, EMAIL, formatPounds, hasPlaceholder, latestDecision,
  mayApprove, mayPrepare, roomEvent, voidApproval, type Answer, type PropertyDeps, type Recipient, type Row, type Status,
} from "./common.js";
import { templateForDraft } from "./template-store.js";
import { buildEmail, MESSAGE_KINDS, SUBJECT_TO_CONTRACT, withOfferFigure, type MessageKind } from "./templates.js";

/**
 * Emails to estate agents, from the CLIENT's own mailbox: an enquiry, a request to view, or an offer. Modelled on
 * the follow-up email after a call (outreach/followups.ts), without a model: the draft is a template. Rules and
 * where each is held:
 *
 *   - never a guessed address        the recipient is typed by a person or supplied in the list file; no address,
 *                                    no proposal (the payload needs one, and the database refuses the status)
 *   - an offer's figure is the       only a member who may approve can set it; it must stand in the words, with
 *     client's own                   "subject to contract", and no other money figure beside it (lintAgentEmail)
 *   - every one needs the client's   the gateway: ceiling rung 2 in code. The yes carries the hash of what was
 *     yes                            shown; an edit voids a waiting or approved yes
 *   - dry run                        the yes is recorded and used up there and then; nothing can ever be sent on it
 *   - daily cap, kill switch         the gateway (`agent_emails_per_day`)
 *   - suppressed, passed on          checked before proposing and again in the moment before sending
 *   - no personal data in events     fixed summaries, no payload; the action type is private
 */

export const AGENT_EMAIL_ACTION = agentEmailAction.name;
/** The same email on the client's standing instruction: an enquiry or a viewing request, never an offer. */
export const AUTO_AGENT_EMAIL_ACTION = autoAgentEmailAction.name;
const MAX_SUBJECT = 120;
const MAX_BODY = 4000;
const MAX_OFFER = 100_000_000;
const FIGURE = /£\s?(\d[\d,]*(?:\.\d+)?)\s?(k|m|bn|thousand|million)?\b/gi;

export interface EmailDraft { kind: MessageKind; subject: string; body: string; offer_amount: number | null }

/**
 * The checks every email must pass before it can wait for a yes or be sent, whoever wrote it. Returns what is
 * wrong, in plain words. Empty: it passes.
 */
export function lintAgentEmail(draft: EmailDraft, to: string | null, askingPrice: number | null = null): string[] {
  const problems: string[] = [];
  const subject = draft.subject ?? "";
  const body = (draft.body ?? "").trim();
  if (to === null) problems.push("it has no recipient: type the estate agent's email address");
  else if (!EMAIL.test(to)) problems.push("the address it would go to is not a valid email address");
  if (!subject.trim()) problems.push("the subject is empty");
  if (subject.length > MAX_SUBJECT) problems.push(`the subject is longer than ${MAX_SUBJECT} characters`);
  if (/[\r\n]/.test(subject)) problems.push("the subject has a line break in it");
  if (!body) problems.push("the message is empty");
  if (body.length > MAX_BODY) problems.push(`the message is longer than ${MAX_BODY} characters`);
  const figures = [...`${subject}\n${body}`.matchAll(FIGURE)];
  if (draft.kind === "offer") {
    if (draft.offer_amount === null) problems.push("the offer has no figure: type the amount you are offering");
    else {
      const shortened = figures.filter((f) => f[2] !== undefined);
      const stated = figures.filter((f) => f[2] === undefined).map((f) => Number((f[1] as string).replace(/,/g, "")));
      if (shortened.length > 0) problems.push("write every money figure in full (for example £185,000, not £185k)");
      if (!stated.includes(draft.offer_amount)) problems.push(`the message does not state the offer of ${formatPounds(draft.offer_amount)}`);
      const other = stated.find((n) => n !== draft.offer_amount);
      if (other !== undefined) problems.push(`the message has another money figure in it (${formatPounds(other)}): an offer states one figure, the offer itself`);
    }
    if (!body.toLowerCase().includes(SUBJECT_TO_CONTRACT)) problems.push(`an offer must say "${SUBJECT_TO_CONTRACT}" in the message`);
  } else if (figures.some((f) => f[2] !== undefined || askingPrice === null || Number((f[1] as string).replace(/,/g, "")) !== askingPrice)) {
    // The asking price is a fact from the listing and may be stated. Any other figure is the start of an offer.
    problems.push("an enquiry or a viewing request must not contain a price other than the asking price: use Make an offer for that");
  }
  // Checked last, so the offer's own missing figure is named first.
  if (hasPlaceholder(`${subject}\n${body}`)) problems.push("it still has a part in [square brackets] to fill in or take out");
  return problems;
}

/** The most the sheet says to pay: the top price of its best play. */
export function sheetMaxPrice(sheet: unknown): number | null {
  const s = sheet as { best?: unknown; plays?: { name?: unknown; max_price?: unknown }[] } | null;
  const plays = Array.isArray(s?.plays) ? s.plays : [];
  const best = plays.find((p) => p?.name === s?.best) ?? plays[0];
  return typeof best?.max_price === "number" && Number.isFinite(best.max_price) ? best.max_price : null;
}

/** Things the client should see before saying yes to an offer. They do not stop it: the client decides. */
export function offerWarnings(draft: { kind: string; offer_amount: number | null }, sheet: unknown, askingPrice: number | null): string[] {
  if (draft.kind !== "offer" || draft.offer_amount === null) return [];
  const warnings: string[] = [];
  if (askingPrice !== null && draft.offer_amount > askingPrice) warnings.push(`this offer (${formatPounds(draft.offer_amount)}) is above the asking price (${formatPounds(askingPrice)})`);
  const max = sheetMaxPrice(sheet);
  if (max !== null && draft.offer_amount > max) warnings.push(`this offer (${formatPounds(draft.offer_amount)}) is above the most the sheet says to pay (${formatPounds(max)})`);
  return warnings;
}

export interface MessageView {
  id: string;
  propertyId: string;
  kind: MessageKind;
  status: string;
  to: Recipient | null;
  subject: string;
  body: string;
  /** Whole pounds. Only an offer has one. */
  offerAmount: number | null;
  /** What the checks found wrong. Empty: it passes. */
  problems: string[];
  /** Shown before a yes; they do not stop it. */
  warnings: string[];
  /** The hash of exactly what "Send" would send. null while it cannot be sent. Send it back with the decision. */
  payloadHash: string | null;
  createdAt: string;
  updatedAt: string;
  sentAt: string | null;
  /** The mailbox it went from. */
  from: string | null;
  /** Why it was not sent, or why it waits (fixed codes). */
  reason: string | null;
  /** Words to show beside it, when there are any (dry run). */
  note: string | null;
  /** True when the client's setting drafted it, not a person. */
  auto: boolean;
  /** When it will go without asking, unless it is stopped first. null: it will not. */
  sendsAt: string | null;
}

/** What an automatic send carries: no offer figure, because it is never an offer. */
export const autoPayloadOf = (row: Row): { message_id: string; property_id: string; kind: string; to: string; subject: string; body: string } | null =>
  row.to_address && row.kind !== "offer"
    ? { message_id: row.property_message_id, property_id: row.property_id, kind: row.kind, to: row.to_address, subject: row.subject, body: row.body }
    : null;

export const payloadOf = (row: Row): { message_id: string; property_id: string; kind: string; to: string; subject: string; body: string; offer_amount: number | null } | null =>
  row.to_address && (row.kind !== "offer" || row.offer_amount !== null)
    ? { message_id: row.property_message_id, property_id: row.property_id, kind: row.kind, to: row.to_address, subject: row.subject, body: row.body, offer_amount: row.offer_amount === null ? null : Number(row.offer_amount) }
    : null;

const asDraft = (row: Row): EmailDraft => ({ kind: row.kind, subject: row.subject, body: row.body, offer_amount: row.offer_amount === null ? null : Number(row.offer_amount) });

export function viewMessage(row: Row): MessageView {
  const payload = payloadOf(row);
  return {
    id: row.property_message_id, propertyId: row.property_id, kind: row.kind, status: API_STATUS[row.status as Status] ?? row.status,
    to: row.to_address ? { name: row.to_name ?? null, email: row.to_address } : null,
    subject: row.subject, body: row.body, offerAmount: row.offer_amount === null ? null : Number(row.offer_amount),
    problems: (row.problems as string[] | null) ?? [], warnings: (row.warnings as string[] | null) ?? [],
    payloadHash: payload ? hashPayload(payload) : null,
    createdAt: (row.created_at as Date).toISOString(), updatedAt: (row.updated_at as Date).toISOString(),
    sentAt: row.sent_at ? (row.sent_at as Date).toISOString() : null, from: row.from_address ?? null,
    reason: row.status === "sent" ? null : (row.not_sent_reason ?? row.failure ?? null),
    note: row.status === "approved_not_sent" ? DRY_RUN_NOTE : null,
    auto: row.auto === true, sendsAt: row.status === "scheduled" && row.auto_send_at ? (row.auto_send_at as Date).toISOString() : null,
  };
}

/** The house's asking price: the one figure an enquiry or a viewing request may state. */
export async function askingPrice(tx: Tx, propertyId: string): Promise<number | null> {
  const p = (await tx.query("select price, market from properties where property_id = $1", [propertyId])).rows[0];
  return p && p.market === "on" ? Number(p.price) : null;
}

/** Why this house's agent may not be written to now, or null. */
export async function blockedReason(tx: Tx, propertyId: string, to: string | null): Promise<string | null> {
  const p = (await tx.query("select business_id, market, on_list from properties where property_id = $1", [propertyId])).rows[0];
  if (!p) return "not_found";
  if (p.market !== "on") return "not_on_the_market";
  // A lead the newest list no longer names: kept, and nobody is written to about it.
  if (p.on_list === false) return "off_the_list";
  if ((await latestDecision(tx, propertyId))?.decision === "pass") return "house_passed";
  if (to) {
    const address = to.toLowerCase();
    const suppressed = await tx.query(
      "select 1 from suppressions where (business_id is null or business_id = $1) and ((kind = 'email' and value_key = $2) or (kind = 'domain' and value_key = $3)) limit 1",
      [p.business_id, address, address.split("@")[1] ?? ""]);
    if (suppressed.rows.length > 0) return "suppressed";
  }
  return null;
}

const VOID_SUMMARY: Record<string, string> = {
  payload_changed: "An email to an estate agent was changed after it was shown, so its approval is void",
};
const voidFor = (tx: Tx, tenantId: string, approvalId: string | null, reason: string, now: Date) =>
  voidApproval(tx, { tenantId, approvalId, reason, actionType: AGENT_EMAIL_ACTION, now, summary: VOID_SUMMARY[reason] ?? "An email to an estate agent had its approval withdrawn" });

/** Set aside every open email for a house (the client passed on it). Inside the caller's transaction. */
export async function setAsideMessages(tx: Tx, tenantId: string, propertyId: string, reason: string, now: Date): Promise<number> {
  const open = (await tx.query("select property_message_id, approval_id from property_messages where property_id = $1 and status in ('draft', 'scheduled', 'waiting', 'approved') for update", [propertyId])).rows;
  for (const o of open) {
    await voidFor(tx, tenantId, o.approval_id, reason, now);
    await tx.query("update property_messages set status = 'not_sent', auto_send_at = null, not_sent_reason = $2, updated_at = $3 where property_message_id = $1", [o.property_message_id, reason, now]);
  }
  return open.length;
}

// ---- the mail connector (live mode only) ------------------------------------------------

/**
 * The connector for `property.send_agent_email` in LIVE mode. It holds the client's mailbox and nothing else holds
 * it. It sends exactly the stored email, once, and only on a yes that was given in live mode: in the moment
 * before sending it claims the row and checks again that the house was not passed on and the address is not
 * suppressed. In dry run this connector is not built at all.
 */
export function createAgentMailConnector(options: { db: Db; mailbox: Mailbox | null; now?: () => Date; log?: (line: string) => void }): Connector {
  const clock = options.now ?? (() => new Date());
  const log = options.log ?? ((line: string) => console.error(line));
  return {
    async execute(call: ConnectorCall): Promise<ConnectorResult> {
      if (!options.mailbox) throw new ControlError("client_mail_not_connected", "the client's mailbox is not connected");
      const payload = call.payload as NonNullable<ReturnType<typeof autoPayloadOf>>;
      const auto = call.actionType === AUTO_AGENT_EMAIL_ACTION;
      const claimed = await options.db.tx(call.tenantId, async (tx) => {
        const row = (await tx.query("select * from property_messages where property_message_id = $1 and property_id = $2 and business_id = $3 for update", [payload.message_id, payload.property_id, call.businessId])).rows[0];
        if (!row) return "no_such_message";
        if (auto) {
          // On the client's standing instruction: only what the setting itself drafted, only once its wait is over,
          // and never an offer.
          if (row.status !== "scheduled" || row.auto !== true || !row.auto_send_at) return "already_handled";
          if ((row.auto_send_at as Date).getTime() > clock().getTime()) return "not_due";
          if (row.kind === "offer") return "an_offer_is_never_automatic";
          if (hashPayload(autoPayloadOf(row)) !== hashPayload(payload)) return "message_changed";
        } else {
          if (row.status !== "approved") return "already_handled";
          // Only a yes given while live can send. A yes from dry run never reaches here, and is refused if it does.
          if (row.approved_mode !== "live") return "approved_in_dry_run";
          // What is sent is what is stored, and what was approved is the same thing.
          if (hashPayload(payloadOf(row)) !== hashPayload(payload)) return "message_changed";
        }
        if (lintAgentEmail(asDraft(row), row.to_address, await askingPrice(tx, row.property_id)).length > 0) return "fails_checks";
        const blocked = await blockedReason(tx, payload.property_id, payload.to);
        if (blocked) {
          await tx.query("update property_messages set status = 'not_sent', auto_send_at = null, not_sent_reason = $2, updated_at = $3 where property_message_id = $1", [payload.message_id, blocked, clock()]);
          return blocked;
        }
        // `approved_mode` is the mode the go-ahead stood in: for an automatic one, the mode it was released in. This connector exists in live mode only.
        await tx.query("update property_messages set status = 'sending', auto_send_at = null, approved_mode = case when $3 then 'live' else approved_mode end, updated_at = $2 where property_message_id = $1", [payload.message_id, clock(), auto]);
        return null;
      });
      // A fixed code only: an error's own words could carry the address.
      if (claimed) throw new ControlError(claimed, `the email was not sent: ${claimed}`);
      let messageId: string;
      try {
        ({ messageId } = await options.mailbox.send({ to: payload.to, subject: payload.subject, text: payload.body }));
      } catch (err) {
        if (err instanceof MailboxLoginError || err instanceof MailboxUnreachableError) {
          // It certainly did not go: back to where it was, with why.
          const code = err instanceof MailboxLoginError ? "mailbox_login_failed" : "mail_unreachable";
          await options.db.tx(call.tenantId, (tx) => tx.query("update property_messages set status = case when $4 then 'draft' else 'approved' end, approved_mode = case when $4 then null else approved_mode end, failure = $2, updated_at = $3 where property_message_id = $1 and status = 'sending'", [payload.message_id, code, clock(), auto]));
          log(`agent email not sent: ${code} (nothing went)`);
          throw new ControlError(code, "the email was not sent: nothing went");
        }
        const code = typeof (err as { networkCode?: unknown } | null)?.networkCode === "string" && /^[A-Z0-9_]{1,40}$/.test((err as { networkCode: string }).networkCode) ? (err as { networkCode: string }).networkCode : "UNKNOWN";
        await options.db.tx(call.tenantId, (tx) => tx.query("update property_messages set status = 'failed', failure = $2, updated_at = $3 where property_message_id = $1", [payload.message_id, `send_failed:${code}`, clock()]));
        log(`agent email failed to send: send_failed ${code} (not tried again: it may have gone)`);
        throw new ControlError("mail_send_failed", `the mail server did not accept the message (${code})`);
      }
      const sentAt = clock();
      await options.db.tx(call.tenantId, (tx) => tx.query(
        "update property_messages set status = 'sent', message_id = $2, sent_at = $3, from_address = $4, failure = null, not_sent_reason = null, updated_at = $3 where property_message_id = $1",
        [payload.message_id, messageId, sentAt, options.mailbox?.address ?? null]));
      return { reference: messageId, output: { message_id: payload.message_id } };
    },
    async readBack(_call: ConnectorCall, result: ConnectorResult): Promise<ReadBackResult> {
      if (!options.mailbox) return { verified: false };
      return { verified: await options.mailbox.sentContains(result.reference) };
    },
  };
}

// ---- the service the runtime uses --------------------------------------------------------

type Made = Answer<{ message: MessageView; held: string | null }>;
type Decided = Answer<{ result: { status: string; reason?: string; note?: string } }>;

function checkOffer(value: unknown): { ok: true; amount: number | null | undefined } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, amount: value as null | undefined };
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > MAX_OFFER) return { ok: false };
  return { ok: true, amount: value };
}

export function createMessages(deps: PropertyDeps) {
  const { db, tenantId } = deps;
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.tx(tenantId, fn);
  const load = (t: Tx, id: string) => t.query("select * from property_messages where property_message_id = $1", [id]).then((r) => r.rows[0] as Row | undefined);
  const event = (t: Tx, businessId: string, reasonCode: string, summary: string) => roomEvent(t, { tenantId, businessId, reasonCode, summary, now: deps.clock() });

  /** Bring each email into line with the answer its approval was given elsewhere, or its running out. */
  async function sync(): Promise<void> {
    const now = deps.clock();
    await tx((t) => t.query(
      `update property_messages m
          set status = case when a.status = 'rejected' then 'not_sent'
                            when a.status = 'approved' and a.consumed_at is null and a.expires_at > $1 then 'approved'
                            else 'draft' end,
              not_sent_reason = case when a.status = 'rejected' then 'you_said_do_not_send' else m.not_sent_reason end,
              approval_id = case when a.status = 'rejected' or (a.status = 'approved' and a.consumed_at is null and a.expires_at > $1) then m.approval_id else null end,
              decided_at = coalesce(m.decided_at, a.decided_at), updated_at = $1
         from approvals a
        where a.approval_id = m.approval_id and m.status in ('waiting', 'approved')
          and (a.status in ('rejected', 'expired', 'voided') or a.expires_at <= $1
               or (a.consumed_at is not null and exists (select 1 from actions x where x.approval_id = a.approval_id and x.status = 'failed'))
               or (m.status = 'waiting' and a.status = 'approved'))`,
      [now]));
  }

  /** Why a draft cannot wait for a yes just now, or null. */
  async function heldReason(t: Tx, row: Row): Promise<string | null> {
    if (!row.to_address) return "no_recipient";
    if (lintAgentEmail(asDraft(row), row.to_address, await askingPrice(t, row.property_id)).length > 0) return "fails_checks";
    return blockedReason(t, row.property_id, row.to_address);
  }

  /**
   * Put a ready draft to the gateway, where it waits for the client's yes. Never without a recipient, never with a
   * check failing, never for a house that was passed on or to an address that is suppressed.
   */
  async function propose(id: string): Promise<{ status: Status; held: string | null }> {
    const ready = await tx(async (t) => {
      const row = await load(t, id);
      if (!row) return { status: "not_sent" as Status, held: "not_found" };
      if (row.status !== "draft") return { status: row.status as Status, held: null };
      const held = await heldReason(t, row);
      if (held) return { status: "draft" as Status, held };
      // The ceiling in code is rung 2. Below it (no rung set), nothing is put to anyone.
      if (Math.min(await readRung(t, row.business_id, AGENT_EMAIL_ACTION), agentEmailAction.maxRung) < 2) return { status: "draft" as Status, held: "recommend_only" };
      return { row };
    });
    if (!("row" in ready)) return ready;
    const { row } = ready;
    const result = await deps.gateway.submit({
      tenantId, businessId: row.business_id, department: DEPARTMENT, actionType: AGENT_EMAIL_ACTION,
      actionKey: `property-email:${id}:${randomUUID()}`, payload: payloadOf(row),
      // A fixed line: the reasoning is shown in the house, which carries no name or address.
      reason: "Email to an estate agent",
    });
    deps.changed();
    if (result.outcome === "waiting_approval") {
      await tx((t) => t.query("update property_messages set status = 'waiting', approval_id = $2, approved_mode = null, updated_at = $3 where property_message_id = $1 and status = 'draft'", [id, result.approvalId, deps.clock()]));
      return { status: "waiting", held: null };
    }
    if (result.outcome === "refused") return { status: "draft", held: result.reason };
    // Rung 2 is the ceiling: nothing else can come back. If it ever did, the email is not treated as sent.
    return { status: "draft", held: "recommend_only" };
  }

  const answer = async (id: string, held: string | null): Promise<Made> => {
    const row = await tx((t) => load(t, id));
    return row ? { status: 200, message: viewMessage(row), held } : { status: 404 };
  };

  /** Keep what a person typed as the house's agent, for the next draft. */
  async function rememberAgent(t: Tx, propertyId: string, to: Recipient, now: Date, by: string): Promise<void> {
    await t.query(
      "update properties set agent_name = $2, agent_email = $3, agent_source = 'typed', agent_typed_by = $5, updated_at = $4 where property_id = $1 and market = 'on' and (agent_email is distinct from $3 or agent_name is distinct from $2)",
      [propertyId, to.name, to.email, now, by]);
  }

  /** Draft one email for a house on the market, from its template. Replaces an open one of the same kind. */
  async function create(propertyId: string, body: unknown): Promise<Made> {
    const b = (body ?? {}) as { kind?: unknown; to?: unknown; offerAmount?: unknown };
    if (typeof b.kind !== "string" || !(MESSAGE_KINDS as readonly string[]).includes(b.kind)) return { status: 422, reason: "kind must be enquire, viewing or offer" };
    const kind = b.kind as MessageKind;
    const recipient = checkRecipient(b.to);
    if (!recipient.ok) return { status: 422, reason: recipient.reason };
    const offer = checkOffer(b.offerAmount);
    if (!offer.ok) return { status: 422, reason: "offerAmount must be a whole number of pounds" };
    if (offer.amount != null && kind !== "offer") return { status: 422, reason: "only an offer has a figure" };
    if (!isUuid(propertyId)) return { status: 404 };
    const actor = await deps.actor();
    if (!mayPrepare(actor)) return { status: 403, reason: "not_permitted" };
    // The figure of an offer is the client's own: nobody else types it.
    if (offer.amount != null && !mayApprove(actor)) return { status: 403, reason: "only_the_client_sets_an_offer" };
    const now = deps.clock();
    const id = randomUUID();
    try {
      const made = await tx(async (t): Promise<Answer<{ ok: true }>> => {
        const house = (await t.query("select * from properties where property_id = $1 for update", [propertyId])).rows[0];
        if (!house) return { status: 404 };
        if (house.market !== "on") return { status: 409, reason: "not_on_the_market" };
        if (house.on_list === false) return { status: 409, reason: "off_the_list" };
        // A lead with no full sheet: an enquiry or a viewing request only, and only when the list gives the agent's
        // own page for it (a road with no house number is not enough to say which house is meant). An offer is made
        // from a costed sheet.
        if (!house.sheet && kind === "offer") return { status: 409, reason: "offer_needs_a_sheet" };
        if (!house.sheet && !house.listing_url) return { status: 409, reason: "no_listing_link" };
        if ((await latestDecision(t, propertyId))?.decision === "pass") return { status: 409, reason: "house_passed" };
        const signer = await clientName(t);
        if (!signer) return { status: 409, reason: "no_client" };
        // Who it goes to: what a person just typed, else what a person typed before or the list file supplied. Never anything else.
        const to: Recipient | null = recipient.to ?? (house.agent_email ? { name: house.agent_name ?? null, email: house.agent_email } : null);
        if (recipient.to) await rememberAgent(t, propertyId, recipient.to, now, actor.memberId);
        await lock(t, "property-messages", propertyId, kind);
        // One open email of a kind per house: an older one that has not gone is set aside, and its yes withdrawn.
        const old = (await t.query("select property_message_id, approval_id from property_messages where property_id = $1 and kind = $2 and status in ('draft', 'scheduled', 'waiting', 'approved')", [propertyId, kind])).rows;
        for (const o of old) {
          await voidFor(t, tenantId, o.approval_id, "replaced", now);
          await t.query("update property_messages set status = 'not_sent', auto_send_at = null, not_sent_reason = 'replaced_by_a_newer_draft', updated_at = $2 where property_message_id = $1", [o.property_message_id, now]);
        }
        const amount = offer.amount ?? null;
        // The client's own wording if they have saved any, checked again now: a template that breaks a rule is not used.
        const stored = await templateForDraft(t, house.business_id, kind);
        if (!stored.ok) return { status: 409, reason: "template_not_valid" };
        const draft = { kind, ...buildEmail(kind, stored.template, { address: house.address, postcode: house.postcode, agentName: to?.name ?? null, clientName: signer, offerAmount: amount, askingPrice: Number(house.price), listingUrl: house.listing_url ?? null, contact: stored.contact }), offer_amount: amount };
        await t.query(
          `insert into property_messages (property_message_id, tenant_id, business_id, property_id, kind, offer_amount, offer_set_by, to_name, to_address, subject, body, problems, warnings, status, created_by, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, 'draft', $14, $15, $15)`,
          [id, tenantId, house.business_id, propertyId, kind, amount, amount === null ? null : actor.memberId, to?.name ?? null, to?.email ?? null, draft.subject, draft.body,
           JSON.stringify(lintAgentEmail(draft, to?.email ?? null, Number(house.price))), JSON.stringify(offerWarnings(draft, house.sheet, Number(house.price))), actor.memberId, now]);
        await event(t, house.business_id, "agent_email_drafted", "An email to an estate agent was drafted");
        return { status: 200, ok: true };
      });
      if (made.status !== 200) return made;
    } catch (err) {
      if (isUniqueViolation(err)) return { status: 409, reason: "already_open" };
      throw err;
    }
    deps.changed();
    const proposed = await propose(id);
    return answer(id, proposed.held);
  }

  /** Change the subject, the words, who it goes to, or an offer's figure. Any change of what would be sent voids a yes. */
  async function edit(id: string, body: unknown): Promise<Made> {
    if (!isUuid(id)) return { status: 404 };
    const b = (body ?? {}) as { subject?: unknown; body?: unknown; to?: unknown; offerAmount?: unknown };
    if (b.subject !== undefined && (typeof b.subject !== "string" || b.subject.length > 200)) return { status: 422, reason: "subject must be text of at most 200 characters" };
    if (b.body !== undefined && (typeof b.body !== "string" || b.body.length > MAX_BODY)) return { status: 422, reason: `body must be text of at most ${MAX_BODY} characters` };
    if (typeof b.subject === "string" && !b.subject.trim()) return { status: 422, reason: "the subject cannot be empty" };
    if (typeof b.body === "string" && !b.body.trim()) return { status: 422, reason: "the message cannot be empty" };
    const recipient = b.to === undefined ? null : checkRecipient(b.to);
    if (recipient && !recipient.ok) return { status: 422, reason: recipient.reason };
    const offer = checkOffer(b.offerAmount);
    if (!offer.ok) return { status: 422, reason: "offerAmount must be a whole number of pounds" };
    const actor = await deps.actor();
    if (!mayPrepare(actor)) return { status: 403, reason: "not_permitted" };
    await sync();
    const now = deps.clock();
    const done = await tx(async (t): Promise<Answer<{ changed: boolean }>> => {
      const row = (await t.query("select * from property_messages where property_message_id = $1 for update", [id])).rows[0];
      if (!row) return { status: 404 };
      const house = (await t.query("select sheet, price from properties where property_id = $1", [row.property_id])).rows[0];
      const oldAmount = row.offer_amount === null ? null : Number(row.offer_amount);
      const amount = offer.amount === undefined ? oldAmount : offer.amount;
      if (amount !== oldAmount) {
        if (row.kind !== "offer") return { status: 422, reason: "only an offer has a figure" };
        if (!mayApprove(actor)) return { status: 403, reason: "only_the_client_sets_an_offer" };
      }
      const words = typeof b.body === "string" ? b.body.replace(/\r\n/g, "\n").trim() : (row.body as string);
      const next = {
        kind: row.kind as MessageKind,
        subject: typeof b.subject === "string" ? b.subject.trim().replace(/\s+/g, " ") : (row.subject as string),
        // A new figure is put into the words wherever the old one stood, so the two cannot drift apart unseen.
        body: amount !== oldAmount ? withOfferFigure(words, oldAmount, amount) : words,
        offer_amount: amount,
        to_name: recipient?.ok ? (recipient.to?.name ?? null) : (row.to_name as string | null),
        to_address: recipient?.ok ? (recipient.to?.email ?? null) : (row.to_address as string | null),
      };
      const payloadChanged = next.subject !== row.subject || next.body !== row.body || next.to_address !== row.to_address || next.offer_amount !== oldAmount;
      const changed = payloadChanged || next.to_name !== row.to_name;
      if (!changed) return { status: 200, changed: false };
      if (!["draft", "scheduled", "waiting", "approved", "approved_not_sent"].includes(row.status)) return { status: 409, reason: row.status === "sent" || row.status === "sending" ? "already_sent" : `cannot_change_${row.status}` };
      if (recipient?.ok && recipient.to) await rememberAgent(t, row.property_id, recipient.to, now, actor.memberId);
      // What was shown is no longer what would be sent: the yes, or the wait for one, is void, and it is a draft again.
      if (payloadChanged) await voidFor(t, tenantId, row.approval_id, "payload_changed", now);
      await t.query(
        `update property_messages set subject = $2, body = $3, to_name = $4, to_address = $5, offer_amount = $6, offer_set_by = $7, problems = $8::jsonb, warnings = $9::jsonb, updated_at = $10,
                status = case when $11 then 'draft' else status end, auto_send_at = case when $11 then null else auto_send_at end, approval_id = case when $11 then null else approval_id end,
                approved_mode = case when $11 then null else approved_mode end, not_sent_reason = case when $11 then null else not_sent_reason end
          where property_message_id = $1`,
        [id, next.subject, next.body, next.to_name, next.to_address, next.offer_amount, next.offer_amount === null ? null : (amount !== oldAmount ? actor.memberId : row.offer_set_by),
         JSON.stringify(lintAgentEmail(next, next.to_address, house ? Number(house.price) : null)), JSON.stringify(offerWarnings(next, house?.sheet, house ? Number(house.price) : null)), now, payloadChanged]);
      await event(t, row.business_id, "agent_email_edited", "An email to an estate agent was edited");
      return { status: 200, changed: payloadChanged };
    });
    if (done.status !== 200) return done;
    // A changed draft that passes is put to the gateway afresh, to wait for a yes on what it now says. An edit never sends.
    const proposed = done.changed ? await propose(id) : null;
    deps.changed();
    const row = await tx((t) => load(t, id));
    if (!row) return { status: 404 };
    return { status: 200, message: viewMessage(row), held: proposed ? proposed.held : row.status === "draft" ? await tx((t) => heldReason(t, row)) : null };
  }

  /** Record a yes that was given in dry run: used up there and then, so nothing can ever be sent on it. */
  async function closeAsDryRun(row: Row): Promise<Decided> {
    const now = deps.clock();
    await tx(async (t) => {
      if (row.approval_id) await closeDryRunApproval(t, row.approval_id, now);
      await t.query("update property_messages set status = 'approved_not_sent', approved_mode = 'dry_run', not_sent_reason = 'dry_run', decided_at = coalesce(decided_at, $2), updated_at = $2 where property_message_id = $1 and status in ('waiting', 'approved')", [row.property_message_id, now]);
      await event(t, row.business_id, "dry_run", "A yes was recorded in dry run: nothing was sent");
    });
    deps.changed();
    return { status: 200, result: { status: API_STATUS.approved_not_sent, reason: "dry_run", note: DRY_RUN_NOTE } };
  }

  /** "Send" or "Don't send", from the card. A yes carries the hash of what was shown, and is the client's alone. */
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
        tenantId, businessId: row?.business_id, department: DEPARTMENT, approvalId: row?.approval_id ?? null, actionType: AGENT_EMAIL_ACTION, now,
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
        await t.query("update property_messages set status = 'not_sent', auto_send_at = null, not_sent_reason = 'you_said_do_not_send', decided_at = $2, updated_at = $2 where property_message_id = $1 and status in ('draft', 'scheduled', 'waiting', 'approved', 'approved_not_sent')", [id, now]);
        await event(t, row?.business_id, "agent_email_not_sent", "An email to an estate agent was marked not to send");
      });
      deps.changed();
      return say("not_sent", "you_said_do_not_send");
    }

    // send
    if (row.status === "sent") return { status: 409, reason: "already_sent" };
    if (row.status === "sending") return { status: 409, reason: "already_sending" };
    if (row.status === "failed") return { status: 409, reason: "already_tried" };
    if (row.status === "not_sent") return { status: 409, reason: row.not_sent_reason ?? "not_sent" };
    const payload = payloadOf(row);
    if (!payload) return { status: 409, reason: row.to_address ? "no_offer_figure" : "no_recipient" };
    if (hashPayload(payload) !== payloadHash) return { status: 409, reason: "payload_mismatch" };
    if (lintAgentEmail(asDraft(row), row.to_address, await tx((t) => askingPrice(t, row?.property_id))).length > 0) return { status: 409, reason: "fails_checks" };
    // Who may be written to is looked at again now: a house passed on, or an address suppressed, since it was put to wait.
    const blocked = await tx((t) => blockedReason(t, row?.property_id, row?.to_address));
    if (blocked) {
      if (row.status === "waiting" || row.status === "approved") {
        await tx(async (t) => {
          await voidFor(t, tenantId, row?.approval_id ?? null, "no_longer_allowed", now);
          await t.query("update property_messages set status = 'draft', approval_id = null, approved_mode = null, updated_at = $2 where property_message_id = $1 and status in ('waiting', 'approved')", [id, now]);
        });
        deps.changed();
      }
      return { status: 409, reason: blocked };
    }

    if (row.status === "approved_not_sent") {
      // Its yes was given in dry run and is spent. In dry run there is nothing more to do. In live mode, pressing Send
      // now is a NEW yes: it goes back to a draft and through the gateway again, as if it had never been approved.
      if (deps.mode === "dry_run") return { status: 200, result: { status: API_STATUS.approved_not_sent, reason: "dry_run", note: DRY_RUN_NOTE } };
      await tx((t) => t.query("update property_messages set status = 'draft', approval_id = null, approved_mode = null, not_sent_reason = null, updated_at = $2 where property_message_id = $1 and status = 'approved_not_sent'", [id, now]));
      row = await tx((t) => load(t, id));
      if (!row) return { status: 404 };
    }
    if (row.status === "scheduled") {
      // "Send" on one that was going to go by itself: it is the client's own yes now, by the ordinary path.
      await tx((t) => t.query("update property_messages set status = 'draft', auto_send_at = null, not_sent_reason = null, updated_at = $2 where property_message_id = $1 and status = 'scheduled'", [id, now]));
      row = await tx((t) => load(t, id));
      if (!row) return { status: 404 };
    }
    if (row.status === "draft") {
      const proposed = await propose(id);
      if (proposed.status !== "waiting") return { status: 409, reason: proposed.held ?? "not_sent" };
      row = await tx((t) => load(t, id));
      if (!row) return { status: 404 };
    }
    if (row.status === "waiting") {
      // The mode the yes is given in is written down before the yes is: only a yes given while live can ever send.
      await tx((t) => t.query("update property_messages set approved_mode = $2 where property_message_id = $1 and status = 'waiting'", [id, deps.mode]));
      const decided = await decideApproval(db, { tenantId, approvalId: row.approval_id, memberId: actor.memberId, decision: "approve", payloadHash, channel: "app" }, { now });
      if (decided.outcome !== "approved") {
        await sync();
        deps.changed();
        return { status: 409, reason: "reason" in decided ? decided.reason : "refused" };
      }
      await tx((t) => t.query("update property_messages set status = 'approved', decided_at = $2, updated_at = $2 where property_message_id = $1 and status = 'waiting'", [id, now]));
      deps.changed();
      row = await tx((t) => load(t, id));
      if (!row) return { status: 404 };
    }
    // Approved. In dry run, or on a yes that was given in dry run, that is the end of it: recorded, spent, nothing sent.
    if (deps.mode === "dry_run" || row.approved_mode !== "live") return closeAsDryRun(row);
    // Live, with nothing to send it from: it stops here until the client's mailbox is connected.
    if (!deps.mailbox) return say("approved", "no_mailbox");
    if (!row.approval_id) return { status: 409, reason: "not_approved" };
    const done = await deps.gateway.executeApproval({ tenantId, approvalId: row.approval_id });
    deps.changed();
    if (done.outcome === "refused") {
      // A yes that can no longer be used: it is a draft again. Anything else (kill switch, cap) leaves the yes to try again later.
      if (["expired", "payload_changed", "not_approved", "already_used", "not_found"].includes(done.reason)) await sync();
      return say("approved", done.reason);
    }
    let after = await tx((t) => load(t, id));
    if (done.outcome === "execution_failed" && after?.status === "approved") {
      // It certainly did not go (the mail server was not reached, or refused the login), and that yes was spent on
      // the try. It goes back to wait for a new one.
      const why = (after.failure as string | null) ?? "not_sent";
      await tx((t) => t.query("update property_messages set status = 'draft', approval_id = null, approved_mode = null, updated_at = $2 where property_message_id = $1 and status = 'approved'", [id, deps.clock()]));
      const again = await propose(id);
      return say(again.status, why);
    }
    after = after ?? row;
    return say(after.status as Status, done.outcome === "execution_failed" ? (after.not_sent_reason ?? after.failure ?? "not_sent") : null);
  }

  /**
   * An answer given through the general approvals route: the same code as the card's buttons, with one difference.
   * It can only answer the approval it names. An approval that was used up (in dry run, or by a send) is refused
   * here: it never becomes a new yes.
   */
  async function decideByApproval(approvalId: string, decision: "approve" | "reject", payloadHash: string | undefined): Promise<Decided | null> {
    const found = await tx(async (t) => ({
      id: (await t.query("select property_message_id from property_messages where approval_id = $1", [approvalId])).rows[0]?.property_message_id as string | undefined,
      approval: (await t.query("select status, consumed_at, payload_hash from approvals where approval_id = $1", [approvalId])).rows[0],
    }));
    if (!found.id || !found.approval) return null;
    if (found.approval.consumed_at !== null) return { status: 409, reason: "already_used" };
    if (found.approval.status !== "pending" && found.approval.status !== "approved") return { status: 409, reason: `already_${found.approval.status}` };
    return decide(found.id, decision === "approve" ? { decision: "send", payloadHash: payloadHash ?? found.approval.payload_hash } : { decision: "dont_send" });
  }

  /** The emails of one house (or of every house), newest first. */
  async function list(t: Tx, propertyId: string | null): Promise<MessageView[]> {
    const rows = (await t.query(
      "select * from property_messages where ($1::uuid is null or property_id = $1) order by created_at desc, property_message_id limit 2000", [propertyId])).rows;
    return rows.map(viewMessage);
  }

  return { create, edit, decide, decideByApproval, list, sync, propose };
}

export type Messages = ReturnType<typeof createMessages>;
