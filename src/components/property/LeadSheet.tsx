"use client";

/* One lead, opened: the two ratings with the reason for each, what points to it, what to watch for, what the photos
   show, what it is worth and the most to pay, and the things that can be done about it. The emails, letters and
   viewings themselves are the room's own cards (PropertyRoom.tsx), handed in as children, so a lead and a house on
   the short list are worked in exactly the same way.

   Nothing here is about a person: a lead holds no name, no telephone number and no email address. */

import { useState, type ReactNode } from "react";
import { api, cap, gbp, Ratings, why, YourDecision, type Decision, type Lead, type Role } from "./common";

export interface LeadHouse {
  id: string; address: string; postcode: string; market: "on" | "off"; price: number | null; listingUrl: string | null;
  decision: Decision | null; lead: Lead; onList?: boolean;
}

const day = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
/** A list's own name, as words: "properties-with-no-chain" reads "properties with no chain". */
const listName = (slug: string) => slug.replace(/-/g, " ");

function Facts({ rows }: { rows: [string, string][] }) {
  if (rows.length === 0) return null;
  return <table style={{ marginTop: 4 }}><tbody>{rows.map(([k, v]) => <tr key={k}><td>{k}</td><td className="r" style={{ whiteSpace: "normal" }}>{v}</td></tr>)}</tbody></table>;
}

function Points({ label, items, note }: { label: string; items?: string[] | null; note?: string | null }) {
  if (!items || items.length === 0) return null;
  return (
    <div className="card" style={{ marginTop: 12 }}>
      <p className="label">{label}</p>
      <ul className="bul">{items.map((w, i) => <li key={`${i}-${w}`}>{cap(w)}</li>)}</ul>
      {note && <p className="small" style={{ marginTop: 6, color: "var(--muted)" }}>{note}</p>}
    </div>
  );
}

/** `openSheet`: when the house also has a full costed sheet, how to get to it. `children`: its viewings, emails and letters. */
export function LeadSheet({ h, role, back, backLabel, reload, openSheet, children }: { h: LeadHouse; role: Role; back: () => void; backLabel: string; reload: () => Promise<void>; openSheet: (() => void) | null; children: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const lead = h.lead;
  const forSale = h.market === "on";
  const onList = h.onList !== false;
  const act = async (work: () => Promise<{ ok: boolean; status: number; body: { reason?: string } }>, fail?: string) => {
    setBusy(true); setSaid("");
    const r = await work();
    setBusy(false);
    if (!r.ok) setSaid(fail && r.status === 422 ? fail : why(r.body.reason));
    await reload();
    return r.ok;
  };
  const draft = (kind: string) => act(() => api("POST", `houses/${h.id}/messages`, { kind }));
  const decide = (decision: "interested" | "pass", reason?: string) => act(() => api("POST", `houses/${h.id}/decision`, { decision, ...(decision === "pass" ? { reason } : {}) }), "A pass needs a reason. Say why in a few words.");
  const meta = [cap(lead.type), lead.fa ? `${lead.fa} m²` : null, forSale ? "for sale" : "not for sale"].filter(Boolean).join(" · ");
  const levels = lead.most_to_pay_levels ?? [];
  const value: string[] = [
    ...(typeof lead.worth_now === "number" ? [`Worth about ${gbp(lead.worth_now)} as it stands (our estimate).`] : []),
    ...(typeof lead.done_up_value === "number" ? [`Done up: about ${gbp(lead.done_up_value)}${lead.done_up_from ? ` (from ${lead.done_up_from})` : ""}.`] : []),
    ...(typeof lead.most_to_pay === "number" && levels.length === 0 ? [`Most to pay for your return: ${gbp(lead.most_to_pay)}.`] : []),
  ];
  const known: [string, string][] = forSale
    ? [
      ...(typeof lead.days_on_market === "number" ? [["For sale for", `${lead.days_on_market} ${lead.days_on_market === 1 ? "day" : "days"}`] as [string, string]] : []),
      ...(lead.lists && lead.lists.length > 0 ? [["Listed as", lead.lists.map(listName).join("; ")] as [string, string]] : []),
    ]
    : [
      ...(lead.council ? [["Council", lead.council] as [string, string]] : []),
      ...(lead.band ? [["Council tax band", lead.band] as [string, string]] : []),
      ...(lead.certificate_date ? [["Energy certificate dated", day(lead.certificate_date)] as [string, string]] : []),
      ["Last sold", lead.last_sale ? day(lead.last_sale) : "No sale on record"],
    ];
  return (
    <main className="wrap">
      <button type="button" className="link" onClick={back}>{backLabel}</button>
      <div className="card" style={{ marginTop: 12 }}>
        <div className="head">
          <div>
            <p className="label">{forSale ? "For sale" : "Not for sale"}</p>
            <h1 style={{ marginTop: 6, fontSize: 30 }}>{h.address}, {h.postcode}</h1>
            <p className="small" style={{ marginTop: 6 }}>{meta}{h.listingUrl && <> · <a className="link" style={{ fontWeight: 400 }} href={h.listingUrl} target="_blank" rel="noreferrer">see the agent&apos;s page</a></>}</p>
          </div>
          {forSale && h.price !== null && <div style={{ textAlign: "right" }}><div className="price" style={{ fontSize: 30 }}>{gbp(h.price)}</div><div className="small">{lead.price_kind ?? "asking"}</div></div>}
        </div>
        <Ratings sell={lead.sell_rating} profit={lead.profit_rating} sellBasis={lead.sell_basis} profitBasis={lead.profit_basis} />
        {lead.next !== "None" && <p style={{ marginTop: 12, fontSize: 14 }}><b>Suggested next step:</b> {lead.next.toLowerCase()}.</p>}
        {!onList && <p className="note sec">This house is no longer on your list. It is kept here with what you decided about it, and nothing is written to anybody about it.</p>}
        {openSheet && <p style={{ marginTop: 12 }}><button type="button" className="link" onClick={openSheet}>See its full costed sheet</button></p>}
        {onList && (
          <div className="sec">
            <p className="label">{forSale ? "Write to the estate agent" : "Write to the owner"}</p>
            {forSale ? (
              h.listingUrl ? (
                <>
                  <div className="row" style={{ marginTop: 8 }}>
                    <button type="button" className="pill" disabled={busy} onClick={() => draft("enquire")}>Enquire</button>
                    <button type="button" className="pill" disabled={busy} onClick={() => draft("viewing")}>Book a viewing</button>
                  </div>
                  <p className="small" style={{ marginTop: 8 }}>Each one opens a draft for you to read and change, and to type the agent&apos;s email address into. Nothing is sent without your yes.</p>
                </>
              ) : <p className="small" style={{ marginTop: 8 }}>Your list has no agent&apos;s page for this house, so an email cannot be drafted for it.</p>
            ) : (
              <>
                <div className="row" style={{ marginTop: 8 }}>
                  <button type="button" className="pill" disabled={busy} onClick={() => act(() => api("POST", `houses/${h.id}/letters`, { toTheOwner: true }))}>Letter to The Owner</button>
                  <button type="button" className="pill" disabled={busy} onClick={() => act(() => api("POST", `houses/${h.id}/letters`, {}))}>Letter to a name from the title</button>
                </div>
                <p className="small" style={{ marginTop: 8 }}>By post only. A letter to The Owner goes to this house&apos;s own address with no name on it. Either opens a draft for you to read and change. Nothing is posted without your yes.</p>
              </>
            )}
          </div>
        )}
        {role === "client" && <YourDecision decision={h.decision} busy={busy} bad={said !== ""} decide={decide} cancel={() => setSaid("")} />}
        {said && <p role="alert" className="state failed" style={{ marginTop: 10 }}>{said}</p>}
      </div>

      {children}

      <Points label="Why it's here" items={forSale ? lead.why : lead.signs} />
      <Points label="What the photos show" items={lead.seen} note={lead.seen_note} />
      <Points label="Watch for" items={lead.cautions} />

      {(value.length > 0 || levels.length > 0) && (
        <div className="card" style={{ marginTop: 12 }}>
          <p className="label">What it is worth</p>
          {value.map((line) => <p key={line} style={{ marginTop: 6, fontSize: 14 }}>{line}</p>)}
          {levels.length > 0 && (
            <>
              <p className="label sec">Most to pay for your return, by level of works</p>
              <table style={{ marginTop: 4 }}><tbody>{levels.map((l) => <tr key={l.label}><td>{cap(l.label)} <span className="small">(£{l.per_m2} per m², {gbp(l.works)} of works)</span></td><td className="r">{gbp(l.max_price)}</td></tr>)}</tbody></table>
              <p className="small" style={{ marginTop: 8 }}>The level of works is yours to judge when you see the house.</p>
            </>
          )}
        </div>
      )}

      <div className="card" style={{ marginTop: 12 }}>
        <p className="label">What is known</p>
        <Facts rows={known} />
      </div>
    </main>
  );
}
