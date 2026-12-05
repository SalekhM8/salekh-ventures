"use client";

/* One house, opened beside the list: the approved mock-up's sheet. Its head and pills, the one sentence that says
   what it is, the two ratings with the reason for each, the numbers, the most to pay by the works it needs, why it
   is here, what the photos show, what to watch for, and what can be done about it. Under those: whatever is in hand
   for it (emails, letters, viewings), and its full costed sheet when it has one.

   A lead and a house on the short list are the same thing to the runner, so they are opened here alike.
   Nothing here is about a person: a lead holds no name, no telephone number and no email address. */

import { useCallback, useEffect, useRef, useState } from "react";
import { AgentCard, LetterCard, MessageCard, Viewings } from "./Cards";
import { api, cap, dayOf, gbp, HOW_REPLY, kindOf, Pips, place, Points, rated, when, why, type Answered, type Detail, type Lead, type Level, type Opened, type Play, type Role, type Sheet } from "./common";

const TYPE: Record<string, string> = { T: "Terraced", S: "Semi-detached", D: "Detached" };
const month = (iso: string) => new Date(`${iso.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
type Row = [label: string, value: string, note?: string | null, bold?: boolean];

function Table({ rows, className }: { rows: Row[]; className?: string }) {
  return <table className={className}><tbody>{rows.map(([k, v, note, bold]) => <tr key={k}><td>{bold ? <b>{k}</b> : k}{note ? <div className="small">{note}</div> : null}</td><td>{bold ? <b>{v}</b> : v}</td></tr>)}</tbody></table>;
}
const levelRows = (levels: Level[]): Row[] => levels.map((l) => [cap(l.label), gbp(l.max_price), `${gbp(l.works)} of works, at £${l.per_m2} a m²`]);

/** The one sentence under the address, as the mock-up writes it. */
function claimOf(x: Lead): string {
  const levels = x.most_to_pay_levels ?? [];
  const bits: string[] = [];
  if (x.market === "on" && typeof x.price === "number") bits.push(`${x.price_kind === "auction guide" ? "Auction guide" : "Asking"} ${gbp(x.price)}.`);
  if (typeof x.most_to_pay === "number") bits.push(`On your costs the most to pay is ${gbp(x.most_to_pay)}${typeof x.done_up_value === "number" ? `, and done up it should fetch about ${gbp(x.done_up_value)}` : ""}.`);
  else if (levels.length > 0) {
    const low = levels.reduce((a, b) => (b.max_price < a.max_price ? b : a));
    const high = levels.reduce((a, b) => (b.max_price > a.max_price ? b : a));
    if (x.market === "off") {
      // Not for sale and unseen: the two figures assume opposite things about its condition, so the sentence says which goes with which.
      const range = low === high ? gbp(high.max_price) : `${gbp(low.max_price)} with ${low.label.toLowerCase()} to ${gbp(high.max_price)} with ${high.label.toLowerCase()}`;
      bits.push(`Not for sale, and nobody has seen inside. If it needs work${typeof x.done_up_value === "number" ? `, done up it should fetch about ${gbp(x.done_up_value)} and` : ","} the most to pay ${low === high ? "is" : "runs from"} ${range}.`);
      if (typeof x.worth_now === "number") bits.push(`If it is in ordinary condition it is worth about ${gbp(x.worth_now)} today and there is little to gain.`);
    } else {
      if (typeof x.done_up_value === "number") bits.push(`Done up it should fetch about ${gbp(x.done_up_value)}.`);
      bits.push(low === high ? `On your costs the most to pay is ${gbp(high.max_price)}.` : `On your costs the most to pay runs from ${gbp(low.max_price)} with ${low.label.toLowerCase()} to ${gbp(high.max_price)} with ${high.label.toLowerCase()}.`);
    }
  } else bits.push(x.market === "off" ? "Not valued yet." : "No most-to-pay figure yet: nobody has read its photos.");
  return bits.join(" ");
}

function leadNumbers(x: Lead): Row[] {
  const levels = x.most_to_pay_levels ?? [];
  const rows: Row[] = [];
  if (x.market === "on" && typeof x.price === "number") rows.push([x.price_kind === "auction guide" ? "Auction guide" : "Asking price", gbp(x.price)]);
  if (typeof x.worth_now === "number") rows.push(["Worth today, if in ordinary condition", gbp(x.worth_now)]);
  if (typeof x.done_up_value === "number" && (levels.length > 0 || typeof x.most_to_pay === "number")) rows.push(["Done-up value", gbp(x.done_up_value), x.done_up_from ? `From ${x.done_up_from}` : null]);
  if (typeof x.most_to_pay === "number") rows.push(["Most to pay", gbp(x.most_to_pay)]);
  if (typeof x.days_on_market === "number") rows.push(["Days on the market", String(x.days_on_market)]);
  if (x.last_sale) rows.push(["Last sold", month(x.last_sale)]);
  if (x.certificate_date) rows.push(["Energy certificate lodged", month(x.certificate_date)]);
  return rows;
}

/** The cost table of a full sheet, to the pound as the list gives it. */
function costRows(play: Play): Row[] {
  const x = play.numbers;
  return [
    ["Purchase", gbp(x.price)], ["Stamp duty", gbp(x.stamp_duty)], ["Legal", gbp(x.legal)], ["Works", gbp(x.works)],
    ...(typeof x.fees === "number" && x.fees > 0 ? [["Auction reservation fee", gbp(x.fees)] as Row] : []),
    ["Selling costs", gbp(x.selling)], ["All in", gbp(x.all_in), null, true], ["Value after", gbp(play.value)], ["Profit", gbp(play.profit), null, true],
    ["Return on total in", `${Math.round((play.profit / x.all_in) * 100)}%`], ["Break-even price", gbp(play.break_even)], ["Most to pay", gbp(play.max_price), null, true],
  ];
}
const bestPlay = (sheet: Sheet) => sheet.plays.find((p) => p.name === sheet.best) ?? sheet.plays[0];

/** The full costed sheet of a house on the short list. `withChecks`: also what to watch for (when the lead above it has not said). */
function Costed({ sheet, market, withChecks }: { sheet: Sheet; market: "on" | "off"; withChecks: boolean }) {
  const play = bestPlay(sheet);
  if (!play) return null;
  return (
    <div className="grid2">
      <div><h3>The costs {market === "on" ? "at the asking price" : "at its value today"}</h3><Table rows={costRows(play)} /></div>
      <div className="stack" style={{ gap: 22 }}>
        <div>
          <h3>The plan: {play.name}</h3>
          <p style={{ marginTop: 10 }}>Value after works: {play.value_note.replace(/^done up: /, "")}.</p>
          <p className="small" style={{ marginTop: 6 }}>{cap(sheet.worth_note)}: worth {gbp(sheet.worth_now)} as it stands.{play.tested ? ` ${cap(play.tested)}.` : ""}</p>
        </div>
        {withChecks && <Points label="Watch for" items={sheet.checks} />}
        <div>
          <h3>Same street, sold since 2024</h3>
          <table><tbody>
            {sheet.street_sales.length === 0 ? <tr><td className="small">None on this street.</td></tr>
              : sheet.street_sales.slice(0, 4).map(([a, d, p], i) => <tr key={`${a}-${d}-${i}`}><td>{a}<div className="small">{d}</div></td><td>{gbp(p)}</td></tr>)}
          </tbody></table>
        </div>
      </div>
    </div>
  );
}

function RatingCard({ label, n, basis }: { label: string; n: number; basis?: string }) {
  return <div className="inset"><h3>{label}</h3><span className="big">{n}<small>of 5</small></span><Pips n={n} />{basis ? <p>{basis}</p> : null}</div>;
}

/**
 * `id`: the house or lead to show. `changed`: something was done that the list, the counts or another tab may show.
 * The panel keeps its id (`card`) so that choosing a row on a narrow screen can scroll to it.
 */
/** The client's own note on a house: free text, kept when Save is pressed. */
export function Notes({ id, saved, onSaved }: { id: string; saved: { text: string; savedAt: string } | null; onSaved: () => Promise<void> }) {
  const [text, setText] = useState(saved?.text ?? "");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const [seen, setSeen] = useState(saved?.savedAt ?? null);
  if (seen !== (saved?.savedAt ?? null)) { setSeen(saved?.savedAt ?? null); setText(saved?.text ?? ""); }
  const dirty = text.trim() !== (saved?.text ?? "");
  const save = async () => {
    setBusy(true); setSaid("");
    const r = await api("POST", `houses/${id}/note`, { note: text });
    setBusy(false);
    if (!r.ok) setSaid(r.status === 422 ? "A note can be up to 4,000 characters." : why(r.body.reason));
    await onSaved();
  };
  return (
    <div>
      <h3>Your notes</h3>
      <textarea aria-label="Your notes" placeholder="Anything you want to remember about this house" style={{ marginTop: 10 }} value={text} onChange={(e) => setText(e.target.value.slice(0, 4000))} />
      <div className="actions" style={{ marginTop: 10 }}>
        <button type="button" className="btn" disabled={busy || !dirty} onClick={save}>Save</button>
        <span className="small">{said || (saved && !dirty ? `Saved at ${when(saved.savedAt)}.` : dirty ? "Not saved yet." : "")}</span>
      </div>
    </div>
  );
}

export function HouseSheet({ id, role, dryRun, changed, openTalk }: { id: string; role: Role; dryRun: boolean; changed: () => void; openTalk: (id: string) => void }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const [passing, setPassing] = useState(false);
  const [reason, setReason] = useState("");
  const hand = useRef<HTMLDivElement>(null);
  const fetchDetail = useCallback(() => api<Detail>("GET", `houses/${id}`), [id]);
  const apply = useCallback((r: Answered<Detail>) => { if (r.ok) setDetail(r.body); else setMissing(true); }, []);
  useEffect(() => {
    let live = true;
    void fetchDetail().then((r) => { if (live) apply(r); });
    return () => { live = false; };
  }, [apply, fetchDetail]);
  if (missing) return <article className="glass sheet" id="card" aria-live="polite"><p className="small">That house could not be found.</p></article>;
  if (!detail) return <article className="glass sheet" id="card" aria-live="polite"><p className="small">Loading the house…</p></article>;

  const h: Opened = detail.house;
  const lead = h.lead ?? null;
  const sheet = h.sheet;
  const play = sheet ? bestPlay(sheet) : null;
  const forSale = h.market === "on";
  const onList = lead ? h.onList !== false : true;
  const [tone, kind] = kindOf(h.market, lead?.price_kind ?? h.priceKind);
  const reload = async () => { apply(await fetchDetail()); changed(); };
  const act = async (work: () => Promise<Answered<unknown>>, fail?: string, show = false) => {
    setBusy(true); setSaid("");
    const r = await work();
    setBusy(false);
    if (!r.ok) setSaid(fail && r.status === 422 ? fail : why(r.body.reason));
    await reload();
    if (r.ok && show) hand.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    return r.ok;
  };
  const draft = (what: "enquire" | "viewing" | "offer") => act(() => api("POST", `houses/${id}/messages`, { kind: what }), undefined, true);
  const letter = (toTheOwner: boolean) => act(() => api("POST", `houses/${id}/letters`, toTheOwner ? { toTheOwner: true } : {}), undefined, true);
  const decide = (decision: "interested" | "pass", text?: string) => act(() => api("POST", `houses/${id}/decision`, { decision, ...(decision === "pass" ? { reason: text } : {}) }), "Say why in a few words.");
  const shown = ["draft", "scheduled", "waiting_for_you", "approved", "approved_not_sent", "sending", "sent", "failed"];
  const messages = detail.messages.filter((m) => shown.includes(m.status));
  const letters = detail.letters.filter((l) => shown.includes(l.status));

  const type = lead ? cap(lead.type) : sheet ? (TYPE[sheet.type] ?? sheet.type) : null;
  const area = lead?.fa ?? sheet?.fa ?? null;
  const meta = [type, area ? `${Math.round(area)} m²` : null, lead?.council ? place(lead.council) : null, lead?.band ? `energy band ${lead.band}` : null].filter(Boolean).join(" · ");
  const claim = lead ? claimOf(lead)
    : play && h.price !== null ? `${forSale ? `Asking ${gbp(h.price)}.` : `Worth about ${gbp(h.price)} as it stands.`} On your costs the most to pay is ${gbp(play.max_price)}, and done up it should fetch about ${gbp(play.value)}.` : "";
  const sell = lead?.sell_rating ?? sheet?.sell_rating;
  const profit = lead?.profit_rating ?? sheet?.profit_rating;
  const levels = lead ? (lead.most_to_pay_levels ?? []) : (sheet?.max_at ?? []);
  const numbers = lead ? leadNumbers(lead) : [];
  const whyHere = lead ? (forSale ? lead.why : lead.signs) : sheet?.why;
  const seen = lead ? lead.seen : sheet?.seen;
  const canEmail = forSale && onList && (sheet !== null || h.listingUrl !== null);

  return (
    <article className="glass sheet" id="card" aria-live="polite">
      <div className="sheethead">
        <div style={{ minWidth: 0 }}><h2>{h.address}, {h.postcode}</h2>{meta && <p className="small" style={{ marginTop: 6 }}>{meta}</p>}
          {/* The listing itself, first thing on the sheet: the page of the agent or auctioneer where there is one, else a search that finds it. */}
          {forSale && h.listingUrl && <p style={{ marginTop: 12 }}><a className="btn primary" style={{ display: "inline-block", textDecoration: "none" }} href={h.listingUrl} target="_blank" rel="noreferrer">{/google\.[a-z.]+\/search/.test(h.listingUrl) ? "Find the listing" : "Open the listing"}</a></p>}
        </div>
        <div className="actions">
          <span className={`pill ${tone}`}>{kind}</span>
          {lead && onList && lead.next !== "None" && <span className="pill q">Next: {lead.next.toLowerCase()}</span>}
          {!onList && <span className="pill q">No longer on your list</span>}
          {h.decision?.decision === "interested" && <span className="pill w">Interested</span>}
          {h.decision?.decision === "pass" && <span className="pill b">Passed</span>}
        </div>
      </div>
      {claim && <p className="claim">{claim}</p>}
      {(rated(sell) || rated(profit)) && (
        <div className="grid2" style={{ gap: 16 }}>
          {rated(sell) && <RatingCard label="Likely to sell" n={sell} basis={lead?.sell_basis} />}
          {rated(profit) && <RatingCard label="Profit" n={profit} basis={lead?.profit_basis} />}
        </div>
      )}
      {lead && (numbers.length > 0 || levels.length > 0) && (
        <div className="grid2">
          {numbers.length > 0 && <div><h3>The numbers</h3><Table rows={numbers} /></div>}
          {levels.length > 0 && <div><h3>Most to pay, by the works it needs</h3><Table rows={levelRows(levels)} /></div>}
        </div>
      )}
      {!lead && sheet && <Costed sheet={sheet} market={h.market} withChecks={false} />}
      {!lead && levels.length > 0 && <div><h3>Most to pay, by the works it needs</h3><Table rows={levelRows(levels)} /></div>}
      {((whyHere && whyHere.length > 0) || (seen && seen.length > 0)) && (
        <div className="grid2">
          <Points label="Why it's here" items={whyHere} />
          <Points label="What the photos show" items={seen} note={lead ? lead.seen_note : sheet?.seen_note} />
        </div>
      )}
      <Points label="Watch for" items={lead ? lead.cautions : sheet?.checks} />
      {lead && sheet && <details><summary>Its full costed sheet</summary><div style={{ marginTop: 18 }}><Costed sheet={sheet} market={h.market} withChecks /></div></details>}
      <Notes id={id} saved={detail.note ?? null} onSaved={async () => { apply(await fetchDetail()); }} />
      {!onList && <p className="small">This house is no longer on your list. It is kept here with what you decided about it, and nothing is written to anybody about it.</p>}
      {!forSale && !lead && <p className="small">This house is not for sale. The price is a valuation of it today, not an asking price. The only way to reach the owner is a letter.</p>}

      {passing ? (
        <div className="stack">
          <label>Why is it not for you? It goes back to whoever makes your list, so the next one is better.
            <textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value.slice(0, 1000))} />
          </label>
          <div className="actions">
            <button type="button" className="btn primary" disabled={busy || !reason.trim()} onClick={async () => { if (await decide("pass", reason)) { setPassing(false); setReason(""); } }}>Not for me</button>
            <button type="button" className="btn" onClick={() => { setPassing(false); setSaid(""); }}>Cancel</button>
            <span className="small">Anything drafted for this house is set aside and nothing is sent for it. You can change your mind later.</span>
          </div>
        </div>
      ) : (
        <div className="actions">
          {onList && forSale && canEmail && (
            <>
              <button type="button" className="btn primary" disabled={busy} onClick={() => draft("viewing")}>Book a viewing</button>
              <button type="button" className="btn" disabled={busy} onClick={() => draft("enquire")}>Enquire</button>
              {sheet && <button type="button" className="btn" disabled={busy} onClick={() => draft("offer")}>Make an offer</button>}
            </>
          )}
          {onList && !forSale && <button type="button" className="btn primary" disabled={busy} onClick={() => letter(lead !== null)}>Send a letter</button>}
          {role === "client" && <button type="button" className="btn" disabled={busy || h.decision?.decision === "interested"} onClick={() => decide("interested")}>Interested</button>}
          {role === "client" && <button type="button" className="btn" disabled={busy || h.decision?.decision === "pass"} onClick={() => setPassing(true)}>Not for me</button>}
          {onList && !forSale && <span className="small">{lead ? "The letter goes to The Owner and waits for your yes." : "By post only. It opens a draft and waits for your yes."}</span>}
          {onList && forSale && canEmail && <span className="small">Each opens a draft to the estate agent and waits for your yes.</span>}
          {onList && forSale && !canEmail && <span className="small">Your list has no agent&apos;s page for this house, so an email cannot be drafted for it.</span>}
        </div>
      )}
      {said && <p role="alert"><b>{said}</b></p>}
      {h.decision?.decision === "pass" && <p className="small">You passed on this house: {h.decision.reason ?? ""}</p>}

      {(detail.replies ?? []).length > 0 ? (
        <div className="inset stack">
          <div className="sheethead" style={{ alignItems: "center" }}><h3>What came back</h3>{detail.needsReply && <span className="pill b">Needs your reply</span>}</div>
          <table style={{ marginTop: 0 }}><tbody>
            {(detail.replies ?? []).map((r) => <tr key={r.id}><td>{r.said}<div className="small">{r.from === "agent" ? "The agent" : "The owner"}, {HOW_REPLY[r.how]}, {dayOf(r.at)}</div></td></tr>)}
          </tbody></table>
          <div className="actions"><button type="button" className="btn" onClick={() => openTalk(id)}>Open the conversation</button></div>
        </div>
      ) : null}

      <div ref={hand} className="stack" style={{ gap: 16, scrollMarginTop: 120 }}>
        {messages.map((m) => <MessageCard key={m.id} m={m} role={role} dryRun={dryRun} reload={reload} />)}
        {letters.map((l) => <LetterCard key={l.id} l={l} role={role} dryRun={dryRun} reload={reload} />)}
        {(h.viewings ?? []).length > 0 && <Viewings h={h} reload={reload} />}
      </div>
      {(h.viewings ?? []).length === 0 && h.decision?.decision !== "pass" && <details><summary>Record a viewing</summary><div style={{ marginTop: 14 }}><Viewings h={h} reload={reload} /></div></details>}
      {(detail.replies ?? []).length === 0 && <p><button type="button" className="linkbtn" onClick={() => openTalk(id)}>Add a reply you received about this house</button></p>}
      {forSale && sheet && <details><summary>The estate agent&apos;s details</summary><div style={{ marginTop: 14 }}><AgentCard h={h} reload={reload} /></div></details>}
    </article>
  );
}
