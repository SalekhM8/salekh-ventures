"use client";

/* The Unsold tab of the owner's own desk: the layout Salekh approved on 10 Dec 2026.

     UNSOLD: BUY NOW                                     updated nightly
     42 Barford Rd, Blunham MK44 · semi · rated 4 · sold 9 Dec: no
       Available at £210,000 · our ceiling £270,000 · room £60,000 (22%)
       Done up ~£375–403k · full refurb ~£35k · buyer's fees £1,800
       ⚠ Housing association sale: check the legal pack ...
       [Auctioneer's page]  [Deal sheet]  [Mark: offered / passed]

   and under it the offer list: houses for sale rated 1 only because the asking price is up to 15% above the most to pay.

   Every figure is the list's own (strategy/property/code/auctions/unsold.py puts them on the lead): what happened and the price
   after the sale from the auctioneer's own page; the ceiling, rating, level of works and done-up value from the last prediction
   written before the auction day; the works, buyer's fees, the street's sales and the cautions from the lot's own lead. Nothing is
   worked out here. "Offered" and "Passed" are saved with the house as a quick check. */

import { useCallback, useEffect, useState } from "react";
import { api, cap, count, gbp, Head, type DeskHouse, type DeskList, type Lead, type Unsold as UnsoldLot } from "./common";
import { aboveStreet } from "./Desk";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (iso: string) => `${Number(iso.slice(8, 10))} ${MON[Number(iso.slice(5, 7)) - 1]}`;
const month = (ym: string) => `${MON[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
/** "~£35k": a figure the list gives, said to the nearest thousand. */
const k = (n: number) => `~£${Math.round(n / 1000).toLocaleString("en-GB")}k`;
const TYPE: Record<string, string> = { "semi-detached": "semi", terraced: "terraced", detached: "detached" };
/** The offer list: rated 1 only because the asking price is a little high. The same words as the runner's. */
const OFFER = /^(?:Needs about|Photos read: it needs about) (\d{1,2})% off/;
const offOf = (x: Lead) => { const m = OFFER.exec(x.profit_basis); return m && x.profit_rating === 1 ? Number(m[1]) : null; };
/**
 * A caution the card shows: the prediction's open questions, then the lead's own cautions but the buyer's fees (they are on the line
 * above), none twice. When the lead is not the one the prediction was made from, its cautions speak of other figures: only the
 * prediction's open questions are shown.
 */
const warnings = (x: Lead, u: UnsoldLot) => [...u.open_questions.map((q) => `Open question: ${q}`), ...(u.matches ? (x.cautions ?? []).filter((c) => !/^Buyer's fees/.test(c)) : [])].filter((c, i, all) => all.indexOf(c) === i);
const MARKS = [["offered", "Offered"], ["passed", "Passed"]] as const;

/**
 * Where a lot sits: priced at or under our ceiling first, then those with no price stated, then those priced over it; any marked passed
 * last. Within each, as on the Desk, those with no open question first, then the most room, then the better rated.
 */
function order(a: DeskHouse, b: DeskHouse) {
  const u = a.lead.unsold!, v = b.lead.unsold!;
  const passed = (h: DeskHouse) => Number(h.checks?.answers.offer === "passed");
  const group = (x: UnsoldLot) => (x.room === null ? 1 : x.room >= 0 ? 0 : 2);
  const open = (x: UnsoldLot) => Number(x.open_questions.length > 0);
  return passed(a) - passed(b) || group(u) - group(v) || open(u) - open(v) || (v.room_pct ?? 0) - (u.room_pct ?? 0) || v.rating - u.rating || v.auction_date.localeCompare(u.auction_date);
}

function Card({ h, busy, mark }: { h: DeskHouse; busy: boolean; mark: (id: string, to: "offered" | "passed" | null) => void }) {
  const x = h.lead;
  const u = x.unsold!;
  const marked = h.checks?.answers.offer ?? null;
  const sales = u.matches ? (x.street_sales ?? []) : [];
  const price = u.available === null ? null
    : u.room !== null && u.room >= 0 ? `Available at ${gbp(u.available)} · our ceiling ${gbp(u.ceiling)} · room ${gbp(u.room)} (${u.room_pct}%)`
    : `Available at ${gbp(u.available)} · our ceiling ${gbp(u.ceiling)} · ${gbp(-(u.room ?? 0))} over it`;
  const second = [
    u.done_up !== null ? `Done up ${k(u.done_up)}` : "No done-up figure",
    u.works !== null && u.level ? `${lower(u.level)} ${k(u.works)}` : u.level ? `${lower(u.level)} on the photos` : null,
    u.fees !== null ? `buyer's fees ${gbp(u.fees)}` : null,
  ].filter(Boolean).join(" · ");
  // A deal sheet for a lot priced at or under our ceiling, read at that price, from the lead the prediction was made from.
  const sheet = u.matches && u.available !== null && (u.room ?? -1) >= 0 && (x.seen ?? []).length > 0 && (x.profit_levels ?? []).length > 0;
  return (
    <article className="glass sheet" style={{ padding: 24, gap: 12 }}>
      <div className="sheethead">
        <div style={{ minWidth: 0 }}>
          <h2 className="sub" style={{ fontSize: 22 }}>{h.address}, {h.postcode}</h2>
          <p className="small" style={{ marginTop: 6 }}>{[TYPE[x.type] ?? x.type, `rated ${u.rating}`, `sold ${day(u.auction_date)}: no`].join(" · ")}</p>
        </div>
        <div className="actions">
          {marked === "offered" && <span className="pill w">Offered</span>}
          {marked === "passed" && <span className="pill q">Passed</span>}
        </div>
      </div>
      <p className="claim" style={{ fontSize: 19 }}>{price ?? `No price after the sale on the auctioneer's page · our ceiling ${gbp(u.ceiling)}${u.guide !== null ? ` · the guide was ${gbp(u.guide)}` : ""}`}</p>
      <p>{second}</p>
      {sales.length > 0 && <p className="small">Same type on {x.street ?? "its street"}: {sales.slice(0, 4).map((s) => `${/^\d/.test(s.n) ? `No. ${s.n}` : s.n} ${gbp(s.p)} (${month(s.d)})`).join(", ")}. Land Registry.</p>}
      {warnings(x, u).map((w) => <p key={w}>⚠ {cap(w)}</p>)}
      <p className="small">The auctioneer&apos;s page, read {day(u.read_on)}: {u.note || "unsold"}. Our figures are from {day(u.predicted.slice(0, 10))} at {u.predicted.slice(11)}, before the sale.{u.matches ? "" : " The lot has been valued differently since, so only those figures are shown and no deal sheet."}</p>
      <div className="actions">
        {x.url && <a className="btn" style={{ textDecoration: "none" }} href={x.url} target="_blank" rel="noreferrer">Auctioneer&apos;s page</a>}
        {sheet && <a className="btn" style={{ textDecoration: "none" }} href={`/house/property/deal?house=${h.id}`} target="_blank" rel="noreferrer">Deal sheet</a>}
        <span className="small">Mark:</span>
        <div className="chips seg many" role="group" aria-label="Mark this lot">
          {MARKS.map(([id, text]) => <button key={id} type="button" className="chip" aria-pressed={marked === id} disabled={busy} onClick={() => mark(h.id, marked === id ? null : id)}>{text}</button>)}
        </div>
      </div>
    </article>
  );
}
const lower = (label: string) => (label === "Full refurbishment" ? "full refurb" : label.toLowerCase());

/** `turn`: goes up when something elsewhere changed. `changed`: something was saved here. `openFull`: a house on its full sheet. */
export function Unsold({ turn, changed, openFull }: { turn: number; changed: () => void; openFull: (id: string) => void }) {
  const [list, setList] = useState<DeskList | null>(null);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const fetchList = useCallback(() => api<DeskList>("GET", "desk"), []);
  const apply = useCallback((r: Awaited<ReturnType<typeof fetchList>>) => {
    if (r.ok) { setList(r.body); setProblem(""); } else setProblem(r.status === 401 ? "You are signed out. Sign in again." : "Your desk could not be loaded just now. Try again in a moment.");
  }, []);
  useEffect(() => {
    let live = true;
    void fetchList().then((r) => { if (live) apply(r); });
    return () => { live = false; };
  }, [apply, fetchList, turn]);
  const mark = async (id: string, to: "offered" | "passed" | null) => {
    setBusy(true); setSaid("");
    const r = await api("POST", `houses/${id}/checks`, { offer: to });
    setBusy(false);
    if (!r.ok) setSaid("That could not be saved. Try again.");
    apply(await fetchList()); changed();
  };

  const houses = list?.houses ?? [];
  const lots = houses.filter((h) => h.lead.unsold).sort(order);
  const offers = houses.filter((h) => offOf(h.lead) !== null && typeof h.lead.most_to_pay === "number" && typeof h.lead.price === "number").sort((a, b) => (offOf(a.lead) ?? 0) - (offOf(b.lead) ?? 0) || a.lead.rank - b.lead.rank);
  const under = lots.filter((h) => (h.lead.unsold?.room ?? -1) >= 0).length;
  const priced = lots.filter((h) => h.lead.unsold?.available !== null).length;
  const lede = problem ? problem : !list ? "Loading…"
    : lots.length === 0 ? "No auction lot we had a ceiling for is unsold just now. Updated nightly."
    : `${count(lots.length)} auction ${lots.length === 1 ? "lot" : "lots"} we had a ceiling for did not sell. ${count(priced)} ${priced === 1 ? "has" : "have"} a price on the auctioneer's page since, ${count(under)} at or under our ceiling. Updated nightly; each stays 30 days after its auction, or until it sells.`;

  return (
    <>
      <Head title="Unsold: buy now">{lede}</Head>
      {list && !problem && (
        <section className="mid stack" style={{ gap: 16 }}>
          {lots.map((h) => <Card key={h.id} h={h} busy={busy} mark={(id, to) => void mark(id, to)} />)}
          {said && <p role="alert"><b>{said}</b></p>}
          <article className="glass sheet" style={{ padding: 24, gap: 12 }}>
            <div className="sheethead"><h3>Offer list</h3><span className="small">updated nightly</span></div>
            <p className="small">Houses for sale rated 1 only because the asking price is up to 15% above the most to pay at a full refurbishment. An offer at the price that works may be all they need. Photos not read: look before you offer.</p>
            {offers.length === 0 ? <p className="small">None just now.</p> : (
              <table>
                <tbody>
                  <tr><td className="small">House</td><td className="small" style={{ textAlign: "right" }}>Asking</td><td className="small" style={{ textAlign: "right" }}>Most to pay</td><td className="small">Off</td></tr>
                  {offers.map((h) => {
                    const x = h.lead;
                    return (
                      <tr key={h.id}>
                        <td style={{ whiteSpace: "normal" }}>
                          <button type="button" className="linkbtn" style={{ color: "inherit", fontSize: "inherit", textAlign: "left" }} onClick={() => openFull(h.id)}>{h.address}, {h.postcode}</button>
                          <div className="small">{cap(x.type)}{aboveStreet(x) ? " · our done-up figure is a quarter or more above its street's best sale" : ""}{h.listingUrl ? <> · <a href={h.listingUrl} target="_blank" rel="noreferrer">listing</a></> : null}</div>
                        </td>
                        <td style={{ textAlign: "right", whiteSpace: "nowrap", paddingLeft: 12 }}>{gbp(x.price ?? 0)}</td>
                        <td style={{ textAlign: "right", whiteSpace: "nowrap", paddingLeft: 12 }}>{gbp(x.most_to_pay ?? 0)}</td>
                        <td>{offOf(x)}%</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {list.total > list.shown && <p className="small">The desk holds the best {count(list.shown)} of {count(list.total)}: some may not be shown.</p>}
          </article>
        </section>
      )}
    </>
  );
}
