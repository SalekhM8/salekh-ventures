"use client";

/* What the Property room's screens share: the shapes the runner answers with, the one way of asking it anything
   (through the site's own proxy), and the few small pieces every screen draws the same way. */

import { useState } from "react";

export type Role = "client" | "owner";
export interface Decision { decision: "interested" | "pass"; reason: string | null; at: string }
export interface Viewing { id: string; at: string; how: "agent" | "open" | "owner"; status: "booked" | "done" | "cancelled" }
export interface OpenItem { type: "email" | "letter"; id?: string; kind: string | null; status: string }
export interface Level { label: string; per_m2: number; works: number; max_price: number }

/** A lead as the list's maker wrote it: the two ratings with the reason for each, and what is known about the house. */
export interface Lead {
  market: "on" | "off"; a: string; pc: string; num: string; type: string; fa: number | null;
  sell_rating: number; sell_basis: string; profit_rating: number; profit_basis: string; next: string; rank: number;
  cautions?: string[]; worth_now?: number | null; done_up_value?: number | null; done_up_from?: string | null; most_to_pay_levels?: Level[];
  // A house that is for sale.
  price?: number; price_kind?: string; url?: string | null; lists?: string[]; days_on_market?: number | null; seen?: string[] | null; seen_note?: string | null; most_to_pay?: number | null; why?: string[];
  // A house that is not.
  council?: string; band?: string; certificate_date?: string | null; last_sale?: string | null; signs?: string[];
}

/** One lead in the list. */
export interface LeadRow {
  id: string; address: string; postcode: string; market: "on" | "off"; sellRating: number; profitRating: number; type: string | null; floorArea: number | null;
  price: number | null; priceKind?: string | null; next: string; rank: number; onList: boolean; hasSheet: boolean; decision: "interested" | "pass" | null; open: OpenItem[];
}

export interface LeadCounts {
  total: number; offList: number; markets: { on: number; off: number };
  cells: { market: "on" | "off"; sell: number; profit: number; n: number }[];
  next: { next: string; n: number }[]; councils: { council: string; n: number }[];
  version: { label: string; complete: boolean; at: string } | null;
}

export const gbp = (n: number) => `£${Math.round(n).toLocaleString("en-GB")}`;
export const count = (n: number) => n.toLocaleString("en-GB");
export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Why something cannot go, in plain words. */
export const WHY: Record<string, string> = {
  no_recipient: "It has nobody to go to yet. Type the estate agent's email address.", fails_checks: "It cannot be sent as it is. See what needs changing below.",
  suppressed: "That address is on your do-not-contact list.", house_passed: "You passed on this house.", no_title_details: "Type the owner's name and address from the title first.",
  privacy_wording_missing: "The privacy wording for letters has not been supplied yet.", kill_switch: "Everything is stopped at the moment.", cap_exceeded: "Today's limit has been reached. Try again tomorrow.",
  payload_mismatch: "It changed since you last saw it. Read it again, then press the button.", wrong_account: "Only the client can say yes to this.", only_the_client_sets_an_offer: "Only the client can set the figure of an offer.",
  no_mailbox: "Your mailbox is not connected yet, so it has not been sent.", post_not_connected: "Letters cannot be posted yet, so it has not gone.", not_permitted: "You cannot do that here.",
  switched_off: "It did not go by itself: sending without asking was switched off. It needs your yes now.", everything_was_stopped: "It did not go by itself: everything was stopped. It needs your yes now.",
  no_longer_matches_your_rules: "It did not go by itself: the house no longer matches your rules. It needs your yes now.", agent_changed: "It did not go by itself: the agent's address has changed since it was drafted. It needs your yes now.",
  daily_limit: "Today's limit has been reached, so it waits for another day.", monthly_limit: "It did not go by itself: this month's limit for money has been reached. It needs your yes now.",
  already_one_for_this_house: "It did not go by itself: there is already one of these for this house.", title_needs_a_person: "The title has more than one address on it. Type the owner's name and address in yourself.",
  letter_changed: "It did not go by itself: the wording changed since it was drafted. It needs your yes now.",
  already_recorded: "That viewing is already recorded.", already_done: "That viewing is already marked as done.", already_cancelled: "That viewing is already cancelled.",
  recommend_only: "Sending is not switched on for this room.", template_not_valid: "The template for this needs putting right first.", no_offer_figure: "Type the amount you are offering.",
  // Leads, and letters prepared together.
  off_the_list: "This house is no longer on your list, so nothing is written to anybody about it.", no_listing_link: "Your list has no agent's page for this house, so an email cannot be drafted for it.",
  offer_needs_a_sheet: "An offer is made from a full costed sheet, which this house does not have yet.", no_house_number: "The house number is not known, so a letter cannot be posted to it.",
  no_leads_match: "No leads match that are not for sale, not passed on and not written to already.", letter_not_ready: "Your letter is not ready to send to anyone yet: it still has a part in square brackets, or it does not fit one page. Finish it in Your wording first.",
  already_preparing: "Letters are being prepared already. Wait a moment.", not_what_was_shown: "The letters changed since they were shown. Read them again, then say yes.", not_shown: "Read the letters first, then say yes.",
  nothing_to_approve: "There is nothing here waiting for a yes.", no_client: "There is nobody set up to sign the letters yet.",
};
export const why = (reason: string | null | undefined) => (reason ? (WHY[reason] ?? "That could not be done. Try again.") : "");

export async function api<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<{ ok: boolean; status: number; body: T & { reason?: string } }> {
  try {
    const res = await fetch(`/api/house/v1/property/${path}`, { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
    return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as T & { reason?: string } };
  } catch {
    return { ok: false, status: 0, body: {} as T & { reason?: string } };
  }
}

export function Marks({ n }: { n: number }) {
  return <span className="marks" aria-hidden="true">{[1, 2, 3, 4, 5].map((i) => <i key={i} className={i <= n ? "f" : undefined} />)}</span>;
}

const rated = (n: unknown): n is number => typeof n === "number" && n >= 1 && n <= 5;
/** The two ratings out of five. Shown only when the list carries them. With the reason for each when it gives one. */
export function Ratings({ sell, profit, sellBasis, profitBasis }: { sell?: number | null; profit?: number | null; sellBasis?: string; profitBasis?: string }) {
  if (!rated(sell) && !rated(profit)) return null;
  return (
    <div className="rates">
      {rated(sell) && <div><div className="rate"><b>Likely to sell</b><Marks n={sell} /><span>{sell} of 5</span></div>{sellBasis && <p className="small" style={{ marginTop: 2 }}>{sellBasis}</p>}</div>}
      {rated(profit) && <div><div className="rate"><b>Profit</b><Marks n={profit} /><span>{profit} of 5</span></div>{profitBasis && <p className="small" style={{ marginTop: 2 }}>{profitBasis}</p>}</div>}
    </div>
  );
}

/** Where a house or a lead stands, in one line: what waits for a yes, what will go, the decision, or nothing yet. */
export function statusLine(open: OpenItem[], decision: "interested" | "pass" | null, reason?: string | null): [string, string] {
  const waiting = open.find((o) => o.status === "waiting_for_you");
  if (waiting) return ["waiting", waiting.type === "letter" ? "A letter is waiting for your yes" : `${waiting.kind === "offer" ? "An offer" : waiting.kind === "viewing" ? "A viewing request" : "An enquiry"} is waiting for your yes`];
  const going = open.find((o) => o.status === "scheduled");
  if (going) return ["waiting", going.type === "letter" ? "A letter will be posted without asking" : `${going.kind === "viewing" ? "A viewing request" : "An enquiry"} will go without asking`];
  if (decision === "pass") return ["idle", reason === undefined ? "Passed" : `Passed: ${reason ?? ""}`];
  if (decision === "interested") return ["done", "Interested"];
  if (open.length > 0) return ["idle", "A draft is open"];
  return ["idle", "No decision yet"];
}

/** Interested or Pass, with the reason a pass needs. The client's alone. */
export function YourDecision({ decision, busy, bad, decide, cancel }: { decision: Decision | null; busy: boolean; bad: boolean; decide: (decision: "interested" | "pass", reason?: string) => Promise<boolean>; cancel: () => void }) {
  const [passing, setPassing] = useState(false);
  const [reason, setReason] = useState("");
  return (
    <div className="sec rule">
      <p className="label">{passing ? "Pass on this house" : "Your decision"}</p>
      {passing ? (
        <>
          <label className="flabel" htmlFor="pass-reason">Why? It goes back to whoever makes your list, so the next one is better.</label>
          <textarea id="pass-reason" className={`field${bad ? " bad" : ""}`} rows={3} value={reason} onChange={(e) => setReason(e.target.value.slice(0, 1000))} />
          <div className="row" style={{ marginTop: 14 }}>
            <button type="button" className="pill k" disabled={busy || !reason.trim()} onClick={async () => { if (await decide("pass", reason)) { setPassing(false); setReason(""); } }}>Pass on this house</button>
            <button type="button" className="pill" onClick={() => { setPassing(false); cancel(); }}>Cancel</button>
          </div>
          <p className="small" style={{ marginTop: 10 }}>Anything drafted for this house is set aside and nothing is sent for it. You can change your mind later.</p>
        </>
      ) : (
        <>
          <div className="row" style={{ marginTop: 8 }}>
            <button type="button" className={`pill${decision?.decision === "interested" ? " k" : ""}`} disabled={busy} onClick={() => decide("interested")}>Interested</button>
            <button type="button" className={`pill${decision?.decision === "pass" ? " k" : ""}`} disabled={busy} onClick={() => setPassing(true)}>Pass</button>
          </div>
          {decision && <p className={`state ${decision.decision === "interested" ? "done" : "idle"}`} style={{ marginTop: 10 }}>{decision.decision === "interested" ? "You marked this house as interested." : `You passed on this house: ${decision.reason ?? ""}`}</p>}
        </>
      )}
    </div>
  );
}
