"use client";

/* What the Property room's screens share: the shapes the runner answers with, the one way of asking it anything
   (through the site's own proxy), and the few pieces every screen draws the same way: the top bar, the segmented
   control with its sliding thumb, the pills, the five-part bar of a rating. The look is the approved mock-up's
   (see property.css). */

import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

export type Role = "client" | "owner";
export type Tab = "desk" | "unsold" | "today" | "leads" | "inbox" | "pipeline" | "settings";
export interface Decision { decision: "interested" | "pass"; reason: string | null; at: string }
export interface Viewing { id: string; at: string; how: "agent" | "open" | "owner"; status: "booked" | "done" | "cancelled" }
export interface OpenItem { type: "email" | "letter"; id?: string; kind: string | null; status: string }
export interface Level { label: string; per_m2: number; works: number; max_price: number }

export interface ProfitLevel { label: string; works: number; profit: number; ret: number; low: number; high: number; stamp_duty: number; legal: number; selling: number; fees: number }
export interface StreetSale { d: string; n: string; p: number }
/**
 * An auction lot that did not sell (strategy/property/code/auctions/unsold.py): what the auctioneer's page said after the sale, and the
 * price it can be bought for now when the page states one, beside what we said in the last prediction before the auction day.
 * `room`: the ceiling less the price now. `matches`: the lead carried is the one the prediction was made from.
 */
export interface Unsold {
  auction_date: string; read_on: string; note: string; available: number | null; guide: number | null; ceiling: number; rating: number; level: string | null;
  done_up: number | null; predicted: string; works: number | null; fees: number | null; room: number | null; room_pct: number | null; matches: boolean; open_questions: string[];
}
export type Grade = "light" | "full" | "heavy";
/** The quick checks answered on a house, by name: see the Desk's questions. `works` is only ever "done_up" (a level of works is the grade). */
export type CheckAnswers = Partial<{ status: string; works: "done_up"; flags: string[]; number: string; m2: number; lease: number; tenure: string; build: string; structural: string; premium: number; offer: "offered" | "passed" }>;
export interface Checks { answers: CheckAnswers; at: string }
/** A house on the sourcing desk: its lead whole, and what the person has said about it. */
export interface DeskHouse { id: string; address: string; postcode: string; listingUrl: string | null; lead: Lead; decision: "interested" | "pass" | null; passReason: string | null; grade: Grade | null; hasNote: boolean; checks?: Checks | null }
export interface DeskList { houses: DeskHouse[]; total: number; shown: number }

/** A lead as the list's maker wrote it: the two ratings with the reason for each, and what is known about the house. */
export interface Lead {
  market: "on" | "off"; a: string; pc: string; num: string; type: string; fa: number | null;
  sell_rating: number; sell_basis: string; profit_rating: number; profit_basis: string; next: string; rank: number;
  cautions?: string[]; worth_now?: number | null; done_up_value?: number | null; done_up_from?: string | null; most_to_pay_levels?: Level[];
  // A house that is for sale.
  price?: number; price_kind?: string; url?: string | null; lists?: string[]; days_on_market?: number | null; seen?: string[] | null; seen_note?: string | null; most_to_pay?: number | null; why?: string[];
  // The evidence a sourcing desk shows: the profit at the price at each level of works, which level the photos show, and the street's own sales.
  profit_levels?: ProfitLevel[]; seen_level?: string | null; street?: string; street_sales?: StreetSale[];
  // An auction lot that did not sell, put back for 30 days after its sale.
  unsold?: Unsold;
  // A house that is not.
  council?: string; band?: string; certificate_date?: string | null; last_sale?: string | null; signs?: string[];
}

/** One lead in the list. */
export interface LeadRow {
  id: string; address: string; postcode: string; market: "on" | "off"; sellRating: number; profitRating: number; type: string | null; floorArea: number | null;
  price: number | null; priceKind?: string | null; mostToPay?: number | null; mostToPayLow?: number | null; mostToPayHigh?: number | null; doneUpValue?: number | null; next: string; rank: number; onList: boolean; hasSheet: boolean; decision: "interested" | "pass" | null; open: OpenItem[];
}

export interface LeadCounts {
  total: number; offList: number; markets: { on: number; off: number };
  cells: { market: "on" | "off"; sell: number; profit: number; n: number }[];
  next: { next: string; n: number }[]; councils: { council: string; n: number }[];
  version: { label: string; complete: boolean; at: string } | null;
}

export interface Play { name: string; value: number; value_note: string; numbers: { price: number; stamp_duty: number; legal: number; works: number; selling: number; all_in: number; fees?: number }; profit: number; max_price: number; break_even: number; tested: string }
export interface Sheet { fa: number | null; type: string; worth_now: number; worth_note: string; plays: Play[]; best: string; checks: string[]; street_sales: [string, string, number][]; sell_rating?: number; profit_rating?: number; why?: string[]; seen?: string[]; seen_note?: string; max_at?: Level[] }
/** A house on the short list and a lead are the same thing to the runner: either may have a full sheet, a lead, or both. */
export interface Opened {
  id: string; address: string; postcode: string; market: "on" | "off"; listingUrl: string | null; price: number | null; priceKind: string | null; sheet: Sheet | null;
  agent: { name: string | null; email: string; source: string } | null; decision: Decision | null; open: OpenItem[];
  viewings?: Viewing[]; lead?: Lead | null; onList?: boolean;
}
/** A house on the short list: it has a full sheet, and so a price. */
export interface House extends Opened { price: number; priceKind: string; sheet: Sheet }
export interface Message { createdAt?: string; sentAt?: string | null; id: string; kind: "enquire" | "viewing" | "offer"; status: string; to: { name: string | null; email: string } | null; subject: string; body: string; offerAmount: number | null; problems: string[]; warnings: string[]; payloadHash: string | null; reason: string | null; note: string | null; auto?: boolean; sendsAt?: string | null }
export interface Letter { createdAt?: string; sentAt?: string | null; auto?: boolean; sendsAt?: string | null; toTheOwner?: boolean; id: string; status: string; ownerName: string | null; ownerAddress: string | null; titleNumber: string | null; body: string; problems: string[]; notes: string[]; payloadHash: string | null; reason: string | null; note: string | null }
/** A reply the client heard back about a house, as they wrote it down. */
export interface Reply { id: string; propertyId: string; at: string; how: "phone" | "email" | "post" | "in_person" | "text"; from: "owner" | "agent"; said: string; source: string; recordedAt: string; dealtAt: string | null; mayChange: boolean }
export interface Note { text: string; savedAt: string }
export interface Detail { house: Opened; decisions: Decision[]; messages: Message[]; letters: Letter[]; replies?: Reply[]; needsReply?: boolean; note?: Note | null; grade?: { level: Grade; at: string } | null }
/** One conversation in the inbox: a house the client has written about or heard back on. */
export interface Conversation {
  id: string; address: string; postcode: string; market: "on" | "off"; priceKind: string | null; needsReply: boolean; at: string; emails: number; letters: number; replies: number;
  last: { type: "email" | "letter" | "reply"; kind: string | null; status: string | null; how: string | null; from: string | null; text: string | null };
}
export interface InboxList { conversations: Conversation[]; total: number; needsReply: number; shown: number }
export interface ComingUp { total: number; viewings: { id: string; propertyId: string; at: string; how: string; address: string; postcode: string }[] }
export interface Listing { houses: House[]; comingUp?: ComingUp; ratingsNote?: string | null; area?: string | null; mode: "dry_run" | "live"; mailbox: { connected: boolean }; post: { connected: boolean } }

export interface BatchLetter { id: string; propertyId: string; status: string; recipient: string[]; body: string; payloadHash: string | null }
export interface Batch {
  id: string; asked: number; prepared: number; stopped: string | null; count: number; first: BatchLetter[];
  template: { body: string; closing: string; smallPrint: string; privacySupplied: boolean }; shownHash: string;
  standing: { waiting: number; approved: number; approvedNotSent: number; posted: number; failed: number; setAside: number; held: number };
  decidedAt: string | null; mode: "dry_run" | "live";
}
export interface BatchLine { id: string; count: number; prepared: number; createdAt: string }

export type Stage = "waiting" | "interested" | "draft" | "letter_approved" | "email_approved" | "replied" | "viewing_booked" | "viewed" | "passed";
export interface PipelineHouse {
  id: string; address: string; postcode: string; market: "on" | "off"; priceKind: string | null; decision: "interested" | "pass" | null; needsReply?: boolean;
  items: { type: "email" | "letter"; kind: string | null; status: string; batchId: string | null }[]; viewings: { at: string; status: "booked" | "done" }[]; at: string;
}
export interface Pipeline { stages: { stage: Stage; count: number; houses: PipelineHouse[] }[]; shown: number }

export const gbp = (n: number) => `£${Math.round(n).toLocaleString("en-GB")}`;
export const count = (n: number) => n.toLocaleString("en-GB");
export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;
/** A council's name as it is printed: "St Helens", without the list's full stop. */
export const place = (name: string) => name.replace(/\bSt\.(?=\s)/g, "St");
export const HOW_REPLY: Record<string, string> = { phone: "by phone", email: "by email", post: "by post", in_person: "in person", text: "by text" };
export const isId = (s: string | null | undefined): s is string => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);

/** For sale, at auction, or not on the market: the pill's colour and its words, as the mock-up has them. */
export function kindOf(market: "on" | "off", priceKind?: string | null): ["g" | "w" | "q", string] {
  if (market === "off") return ["q", "Off market"];
  return priceKind === "auction guide" ? ["w", "Auction"] : ["g", "For sale"];
}

/** "14:30 on 3 December". */
export const when = (iso: string) => { const d = new Date(iso); return `${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })} on ${d.toLocaleDateString("en-GB", { day: "numeric", month: "long" })}`; };
/** "3 December". */
export const dayOf = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long" });
/** When a viewing is, as the client reads it: "Saturday 5 December at 10:30". The year is said when it is not this one. */
export const viewingTime = (iso: string) => {
  const d = new Date(iso);
  return `${d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) })} at ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
};
export const HOW: Record<string, string> = { agent: "Confirmed by the estate agent", open: "An open viewing", owner: "Agreed with the owner" };

/** Why something cannot go, in plain words. */
export const WHY: Record<string, string> = {
  no_recipient: "It has nobody to go to yet. Type the estate agent's email address.", fails_checks: "It cannot be sent as it is. See what needs changing below.",
  suppressed: "That address is on your do-not-contact list.", house_passed: "You passed on this house.", no_title_details: "Type the owner's name and address from the title first.",
  privacy_wording_missing: "The privacy wording for letters has not been supplied yet.", kill_switch: "Everything is stopped at the moment.", cap_exceeded: "Today's limit has been reached. Try again tomorrow.",
  payload_mismatch: "It changed since you last saw it. Read it again, then press the button.", wrong_account: "Only the client can say yes to this.", only_the_client_sets_an_offer: "Only the client can set the figure of an offer.",
  no_mailbox: "Your mailbox is not connected yet, so it has not been sent.", post_not_connected: "Letters cannot be posted yet, so it has not gone.", not_permitted: "You cannot do that here.",
  switched_off: "It did not go by itself: sending without asking was switched off. It needs your yes now.", everything_was_stopped: "It did not go by itself: everything was stopped. It needs your yes now.",
  no_longer_matches_your_rules: "It did not go by itself: the house no longer matches what you set in Settings. It needs your yes now.", agent_changed: "It did not go by itself: the agent's address has changed since it was drafted. It needs your yes now.",
  daily_limit: "Today's limit has been reached, so it waits for another day.", monthly_limit: "It did not go by itself: this month's limit for money has been reached. It needs your yes now.",
  already_one_for_this_house: "It did not go by itself: there is already one of these for this house.", title_needs_a_person: "The title has more than one address on it. Type the owner's name and address in yourself.",
  letter_changed: "It did not go by itself: the wording changed since it was drafted. It needs your yes now.",
  already_recorded: "That viewing is already recorded.", already_done: "That viewing is already marked as done.", already_cancelled: "That viewing is already cancelled.",
  recommend_only: "Sending is not switched on for this room.", template_not_valid: "Your wording for this needs putting right first. See Settings.", no_offer_figure: "Type the amount you are offering.",
  // Leads, and letters prepared together.
  off_the_list: "This house is no longer on your list, so nothing is written to anybody about it.", no_listing_link: "Your list has no agent's page for this house, so an email cannot be drafted for it.",
  offer_needs_a_sheet: "An offer is made from a full costed sheet, which this house does not have yet.", no_house_number: "The house number is not known, so a letter cannot be posted to it.",
  no_leads_match: "No house in this view is waiting for a letter.", letter_not_ready: "Your letter is not ready to send to anyone yet: it still has a part in square brackets, or it does not fit one page. Finish it in Settings, under Your wording.",
  already_preparing: "Letters are being prepared already. Wait a moment.", not_what_was_shown: "The letters changed since they were shown. Read them again, then say yes.", not_shown: "Read the letters first, then say yes.",
  nothing_to_approve: "There is nothing here waiting for a yes.", no_client: "There is nobody set up to sign the letters yet.",
};
export const why = (reason: string | null | undefined) => (reason ? (WHY[reason] ?? "That could not be done. Try again.") : "");

export interface Answered<T> { ok: boolean; status: number; body: T & { reason?: string } }
/** Ask the runner something, through the site's proxy. `path` is what follows /v1/. */
export async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<Answered<T>> {
  try {
    const res = await fetch(`/api/house/v1/${path}`, { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
    return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as T & { reason?: string } };
  } catch {
    return { ok: false, status: 0, body: {} as T & { reason?: string } };
  }
}
/** The same, for the Property room's own routes. */
export const api = <T,>(method: "GET" | "POST", path: string, body?: unknown) => call<T>(method, `property/${path}`, body);

/**
 * The segmented control: a track with a white thumb that slides to the chosen item. `tabs`: the top bar's navigation
 * (the rest are filters and switches). `value: null` leaves nothing chosen and puts the thumb away.
 */
export function Seg<T extends string>({ items, value, onChange, label, tabs = false, disabled = false, watch }: { items: readonly (readonly [T, string])[]; value: T | null; onChange: (v: T) => void; label: string; tabs?: boolean; disabled?: boolean; watch?: unknown }) {
  const ref = useRef<HTMLDivElement>(null);
  const place = useCallback(() => {
    const seg = ref.current;
    const thumb = seg?.querySelector<HTMLElement>(".thumb");
    if (!seg || !thumb) return;
    const chosen = seg.querySelector<HTMLElement>('[aria-selected="true"],[aria-pressed="true"]');
    thumb.style.width = `${chosen ? chosen.offsetWidth : 0}px`;
    if (chosen) thumb.style.transform = `translateX(${chosen.offsetLeft}px)`;
  }, []);
  const names = items.map(([, text]) => text).join("|");
  useLayoutEffect(() => { place(); }, [place, value, names, watch]);
  useEffect(() => {
    window.addEventListener("resize", place);
    void document.fonts?.ready.then(place);
    return () => window.removeEventListener("resize", place);
  }, [place]);
  return (
    <div ref={ref} className={tabs ? "tabs seg" : "chips seg"} role={tabs ? "tablist" : "group"} aria-label={label}>
      <span className="thumb" aria-hidden="true" />
      {items.map(([id, text]) => (tabs
        ? <button key={id} type="button" role="tab" className="tab" aria-selected={value === id} onClick={() => onChange(id)}>{text}</button>
        : <button key={id} type="button" className="chip" aria-pressed={value === id} disabled={disabled} onClick={() => onChange(id)}>{text}</button>))}
    </div>
  );
}

/** The top bar of every page: the wordmark, a small tag beside it (the client's name, when there is one), and whatever navigation the page has. */
export function Bar({ tag, children }: { tag?: string | null; children?: ReactNode }) {
  return (
    <nav className="bar" aria-label="Views">
      <div className="brand">The White House{tag ? <span>{tag}</span> : null}</div>
      {children}
    </nav>
  );
}

/** The large heading of a page and the one sentence under it. */
export function Head({ title, children }: { title: string; children?: ReactNode }) {
  return <header className="head"><h1>{title}</h1>{children ? <p className="lede">{children}</p> : null}</header>;
}

export const rated = (n: unknown): n is number => typeof n === "number" && n >= 1 && n <= 5;
/** A rating as five parts of a bar. */
export function Pips({ n }: { n: number }) {
  return <div className="pips" aria-hidden="true">{[1, 2, 3, 4, 5].map((i) => <i key={i} className={i <= n ? "on" : undefined} />)}</div>;
}
/** A headed list of plain lines, with a note under it when there is one. Nothing at all when there are no lines. */
export function Points({ label, items, note }: { label: string; items?: string[] | null; note?: string | null }) {
  if (!items || items.length === 0) return null;
  return (
    <div>
      <h3>{label}</h3>
      <ul className="reasons">{items.map((t, i) => <li key={`${i}-${t}`}>{cap(t)}</li>)}</ul>
      {note ? <p className="small" style={{ marginTop: 10 }}>{note}</p> : null}
    </div>
  );
}

const WAITING: Record<string, string> = { offer: "Offer", viewing: "Viewing request", enquire: "Enquiry" };
/** Where a house or a lead stands, in a few words: what waits for a yes, what will go, the decision. null: nothing yet. */
export function standing(open: OpenItem[], decision: "interested" | "pass" | null): string | null {
  const waiting = open.find((o) => o.status === "waiting_for_you");
  if (waiting) return `${waiting.type === "letter" ? "Letter" : (WAITING[waiting.kind ?? "enquire"] ?? "Email")} waiting for your yes`;
  const going = open.find((o) => o.status === "scheduled");
  if (going) return `${going.type === "letter" ? "Letter" : (WAITING[going.kind ?? "enquire"] ?? "Email")} goes without asking`;
  if (decision === "pass") return "Passed";
  if (decision === "interested") return "Interested";
  if (open.length > 0) return "Draft open";
  return null;
}
