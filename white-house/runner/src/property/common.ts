import type { Mailbox } from "../control/connectors/mailbox.js";
import type { PostProvider } from "../control/connectors/post.js";
import type { TitleProvider } from "../control/connectors/title.js";
import type { ActionTypeRegistry } from "../control/action-types.js";
import type { Notifier } from "./notices.js";
import type { Db, Tx } from "../control/db.js";
import { emitEvent } from "../control/events.js";
import type { Gateway } from "../control/gateway.js";
import type { Member } from "../control/members.js";

/**
 * The Property room: shared pieces. One room on a client's one floor. No model is called anywhere in it:
 * every draft is a template filled by code from the house's own row, and edited by a person before it is approved.
 */

export const DEPARTMENT = "property";
export const DAY_MS = 24 * 60 * 60 * 1000;

export type PropertyMode = "dry_run" | "live";
/** Shown wherever a yes was recorded in dry run. */
export const DRY_RUN_NOTE = "Dry run: this would have been sent from your mailbox. Nothing was sent.";
export const DRY_RUN_LETTER_NOTE = "Dry run: this letter would have been posted. Nothing was posted.";

export type Answer<T> = ({ status: 200 } & T) | { status: 404 } | { status: 403 | 409 | 422; reason: string };

export type Status = "draft" | "scheduled" | "waiting" | "approved" | "approved_not_sent" | "sending" | "sent" | "failed" | "not_sent";
/** As the API says it. */
export const API_STATUS: Record<Status, string> = {
  draft: "draft", scheduled: "scheduled", waiting: "waiting_for_you", approved: "approved", approved_not_sent: "approved_not_sent",
  sending: "sending", sent: "sent", failed: "failed", not_sent: "not_sent",
};
export const OPEN: readonly Status[] = ["draft", "scheduled", "waiting", "approved", "sending"];

export const EMAIL = /^[a-z0-9][a-z0-9._%+'-]*@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
/** A UK postcode, as written: "ZZ9 9ZZ". */
export const POSTCODE = /^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$/;

export const formatPounds = (pounds: number): string => `£${Math.round(pounds).toLocaleString("en-GB")}`;

/** One key for one address, however it was typed: lower case, no punctuation, single spaces, postcode with no space. */
export function addressKey(address: string, postcode: string): string {
  const line = address.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  return `${line} ${postcode.toLowerCase().replace(/\s+/g, "")}`;
}

/** The key a postal address is suppressed by: every line of it, as one. */
export function postalKey(lines: string): string {
  return lines.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Text left unfinished in a template: a part in square brackets that a person must replace. */
export const hasPlaceholder = (text: string): boolean => /\[[^\]\n]{2,}\]/.test(text);

export type Recipient = { name: string | null; email: string };

/** A recipient as a person gives it: an email address that looks like one, and a name if given. */
export function checkRecipient(value: unknown): { ok: true; to: Recipient | null } | { ok: false; reason: string } {
  if (value === undefined || value === null) return { ok: true, to: null };
  if (typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "the recipient must be { name, email }" };
  const v = value as { name?: unknown; email?: unknown };
  if (v.name !== undefined && v.name !== null && typeof v.name !== "string") return { ok: false, reason: "the recipient's name must be text" };
  const name = typeof v.name === "string" && v.name.trim() ? v.name.trim().replace(/\s+/g, " ") : null;
  if (name && name.length > 120) return { ok: false, reason: "the recipient's name must be at most 120 characters" };
  if (typeof v.email !== "string" || !v.email.trim()) return { ok: false, reason: "the recipient needs an email address" };
  const email = v.email.trim();
  if (email.length > 254 || !EMAIL.test(email)) return { ok: false, reason: "that email address does not look right" };
  return { ok: true, to: { name, email } };
}

export const isOwner = (m: Member | null): m is Member => m !== null && m.active && m.role === "owner";
export const mayApprove = (m: Member | null): m is Member => m !== null && m.active && m.mayApprove;
/** Who may prepare a draft: the owner (who cannot approve it) or the client. A viewer only reads. */
export const mayPrepare = (m: Member | null): m is Member => isOwner(m) || mayApprove(m);

/** The tenant's Property floor, or null when this tenant has none (the owner's own house has none). */
export async function propertyFloor(tx: Tx): Promise<{ businessId: string; slug: string } | null> {
  const row = (await tx.query("select business_id, slug from businesses where $1 = any (departments) and status = 'active' order by created_at limit 1", [DEPARTMENT])).rows[0];
  return row ? { businessId: row.business_id as string, slug: row.slug as string } : null;
}

/** The latest decision on a house, or null. */
export async function latestDecision(tx: Tx, propertyId: string): Promise<{ decision: "interested" | "pass"; reason: string | null; at: Date; by: string } | null> {
  const row = (await tx.query(
    "select decision, reason, created_at, member_id from property_decisions where property_id = $1 order by created_at desc, property_decision_id desc limit 1", [propertyId])).rows[0];
  return row ? { decision: row.decision, reason: row.reason ?? null, at: row.created_at as Date, by: row.member_id as string } : null;
}

/** One event for the room: a fixed line, never an address, a name or any wording. */
export function roomEvent(tx: Tx, input: { tenantId: string; businessId: string; reasonCode: string; summary: string; now: Date; payload?: unknown }): Promise<number> {
  return emitEvent(tx, { tenantId: input.tenantId, businessId: input.businessId, department: DEPARTMENT, type: "stage", reasonCode: input.reasonCode, summary: input.summary, now: input.now, ...(input.payload === undefined ? {} : { payload: input.payload }) });
}

/**
 * Withdraw the yes, or the wait for one, behind a draft that is no longer what was shown (or is set aside).
 * `summary` is a fixed line.
 */
export async function voidApproval(tx: Tx, input: { tenantId: string; approvalId: string | null; reason: string; actionType: string; summary: string; now: Date }): Promise<boolean> {
  if (!input.approvalId) return false;
  const voided = await tx.query(
    "update approvals set status = 'voided', void_reason = $2, decided_at = coalesce(decided_at, $3) where approval_id = $1 and (status = 'pending' or (status = 'approved' and consumed_at is null)) returning business_id, department, proposal_id",
    [input.approvalId, input.reason, input.now]);
  const a = voided.rows[0];
  if (!a) return false;
  await emitEvent(tx, {
    tenantId: input.tenantId, businessId: a.business_id, department: a.department, proposalId: a.proposal_id, approvalId: input.approvalId,
    actionType: input.actionType, type: "voided", reasonCode: input.reason, now: input.now, summary: input.summary,
  });
  return true;
}

/**
 * A yes recorded in dry run is used up there and then, so that nothing can ever be sent on it: not later today,
 * and not after the runner is switched to live. Returns false when the approval was not there to use.
 */
export async function closeDryRunApproval(tx: Tx, approvalId: string, now: Date): Promise<boolean> {
  const used = await tx.query("update approvals set consumed_at = $2 where approval_id = $1 and status = 'approved' and consumed_at is null returning approval_id", [approvalId, now]);
  return used.rows.length > 0;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = any;

// ---- what the room's services are built with ----

export interface PropertyDeps {
  /** The gateway's role. */
  db: Db;
  /** The UI's role: settings, in the owner's name. */
  uiDb: Db;
  /** The agent tools' role: the only one that may add an output (the weekly summary). */
  agentDb: Db;
  gateway: Gateway;
  tenantId: string;
  clock: () => Date;
  /** "dry_run": a yes is recorded and nothing can be sent. "live": an approved email is sent from the client's mailbox. */
  mode: PropertyMode;
  /** The CLIENT's mailbox. Always null in dry run: it is not built at all. */
  mailbox: Mailbox | null;
  /** The post provider. null: none is connected (there is none yet), so no letter can be posted. */
  post: PostProvider | null;
  /** The title provider. null: none is connected (there is none yet), so no title can be bought. */
  title: TitleProvider | null;
  /** The list of action types the gateway holds: where a standing instruction's rung is written against. */
  actionTypes: ActionTypeRegistry;
  /** Sends the client an email to tell them something (never about a house by name). null: none is set up. */
  notifier: Notifier | null;
  /** Where the client's room is on the site, for the link in such an email. */
  houseUrl: string;
  /** Who is signed in for this call (or, where the runner is not told, the tenant's first owner). */
  actor: () => Promise<Member | null>;
  changed: () => void;
}

/** The client: the member whose mailbox emails go from and who signs them. The first active member who may approve. */
export async function clientName(tx: Tx): Promise<string | null> {
  const row = (await tx.query("select display_name from members where may_approve and status = 'active' order by created_at, member_id limit 1")).rows[0];
  return (row?.display_name as string | undefined) ?? null;
}
