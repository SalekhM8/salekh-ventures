"use client";

/* The deal sheet: one house from the desk on a single page for a buyer, as the approved mock-up
   (demo/deal_sheet_mockup.html). The address is held back: the page gives the kind of house, its size and its
   postcode district, and never the street, the number, the listing's link or the auctioneer's name.

   Every figure is the list's own, read at the level of works the photos show (or the grade the owner gave).
   Nothing is worked out here but the sum of the costs the list gives. The owner prints or saves it and sends it
   themselves: nothing is sent from this page. */

import { useEffect, useState } from "react";
import { api, cap, gbp, type Detail, type Grade, type Lead } from "./common";

const AT: Record<Grade, number> = { light: 0, full: 1, heavy: 2 };
const KIND: Record<string, string> = { "semi-detached": "Semi-detached house", terraced: "Terraced house", detached: "Detached house" };
const money = (n: number) => (n < 0 ? `−${gbp(-n)}` : gbp(n));
const month = (d: string) => new Date(`${d}-01T12:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
/** What must not reach a buyer before they sign: a line that names the house, its street or who is selling it. */
const safe = (line: string, x: Lead) => {
  const street = (x.street ?? "").toLowerCase();
  const l = line.toLowerCase();
  return !(street && l.includes(street)) && !/house number|\bno\. \d|auction house|bond wolfe|butters|venmore|landwood|agent's page|our data says/i.test(line);
};

export function DealSheet({ id }: { id: string }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let live = true;
    void api<Detail>("GET", `houses/${id}`).then((r) => { if (live) { if (r.ok) setDetail(r.body); else setMissing(true); } });
    return () => { live = false; };
  }, [id]);
  if (missing) return <div className="wrap"><article className="glass sheet"><p className="small">That house could not be found.</p></article></div>;
  if (!detail) return <div className="wrap"><article className="glass sheet"><p className="small">Loading…</p></article></div>;
  const x = detail.house.lead ?? null;
  const levels = x?.most_to_pay_levels ?? [];
  const grade = detail.grade?.level ?? null;
  const label = grade && levels[AT[grade]] ? levels[AT[grade]].label : x?.seen_level ?? null;
  const level = levels.find((l) => l.label === label) ?? null;
  const p = (x?.profit_levels ?? []).find((q) => q.label === label) ?? null;
  if (!x || !level || !p || typeof x.done_up_value !== "number" || typeof x.price !== "number" || (x.seen ?? []).length === 0) {
    return <div className="wrap"><article className="glass sheet"><p>A deal sheet is made for a house whose photos have been read and whose figures we stand behind. This one is not there yet.</p></article></div>;
  }
  const auction = x.price_kind === "auction guide";
  // An auction lot that did not sell: its price is the one the auctioneer's page gives since the sale.
  const unsold = auction && x.unsold?.available === x.price;
  const district = detail.house.postcode.split(" ")[0];
  const allIn = x.price + p.stamp_duty + p.legal + p.works + p.fees + p.selling;
  const day = /(\d{1,2} [A-Z][a-z]+ \d{4})/.exec((x.why ?? []).find((w) => w.startsWith("Auction: ")) ?? "")?.[1] ?? null;
  const sales = x.street_sales ?? [];
  const rows: [string, string, boolean?][] = [
    [unsold ? "Purchase, at the price offered since the auction" : auction ? "Purchase, at the guide price" : "Purchase, at the asking price", gbp(x.price)], ["Stamp duty", gbp(p.stamp_duty)], ["Legal", gbp(p.legal)], [`Works: ${level.label.toLowerCase()}`, gbp(p.works)],
    ...(p.fees > 0 ? [["Buyer's fees at the auction", gbp(p.fees)] as [string, string]] : []),
    ["Selling costs", gbp(p.selling)], ["All in", gbp(allIn), true], ["Sale value, done up", gbp(x.done_up_value)], ["Profit", money(p.profit), true], ["Return on everything spent", `${Math.round(p.ret * 100)}%`],
  ];
  const watch = (x.cautions ?? []).filter((c) => safe(c, x));
  const seen = (x.seen ?? []).filter((c) => safe(c, x));
  const checks: [boolean, string, string][] = [
    [true, "Photos of the inside read", (x.seen_note ?? "").replace(/ \([^)]*\)/g, "")],
    [Boolean(x.num), "The house identified in the official records", "Its size, type and energy certificate come from the records for this house, not from the advert."],
    [sales.length >= 2, "Sales on its own road", sales.length > 0 ? `${sales.length} of the same type since 2022, from the Land Registry.` : "None of the same type since 2022."],
    ...(auction ? [[false, "Legal pack read", "Not yet. Nothing here should be relied on until it has been."] as [boolean, string, string]] : []),
    [false, "Viewed in person", "Not yet."],
  ];
  return (
    <div className="wrap deal">
      <nav className="bar" aria-label="Deal sheet">
        <div className="brand">Salekh Ventures<span>Deal sheet</span></div>
        <button type="button" className="btn noprint" onClick={() => window.print()}>Print or save as a PDF</button>
      </nav>
      <header className="head">
        <h1>{KIND[x.type] ?? "House"} to refurbish, {district}</h1>
        <p className="lede">About {Math.round(x.fa ?? 0)} m², postcode district {district}. {unsold ? `Not sold at its auction${day ? ` on ${day}` : ""}, and offered since at ${gbp(x.price)}.` : day ? `To be sold at auction on ${day}.` : "For sale now."} The full address{auction ? ", the legal pack and the viewing times are" : " and the agent's details are"} released when the sourcing agreement is signed.</p>
      </header>
      <article className="glass sheet">
        <p className="claim">{unsold ? "Offered at" : auction ? "Guide" : "Asking"} {gbp(x.price)}. The most to pay for a 20% return is {gbp(level.max_price)}, and done up it should sell for about {gbp(x.done_up_value)}.</p>
        <div className="inset">
          <h3>The numbers</h3>
          <table><tbody>{rows.map(([k, v, bold]) => <tr key={k}><td>{bold ? <b>{k}</b> : k}</td><td>{bold ? <b>{v}</b> : v}</td></tr>)}</tbody></table>
          <p className="small" style={{ marginTop: 10 }}>A cash purchase, twelve months from purchase to sale. Works at £{level.per_m2} a m² over {Math.round(x.fa ?? 0)} m². {auction && !unsold ? `A guide is only where bidding starts: at ${gbp(level.max_price)} the same sums leave a 20% return, and above that they do not.` : `At ${gbp(level.max_price)} the same sums leave a 20% return.`}</p>
        </div>
        <div className="grid2" style={{ gap: 16 }}>
          <div className="inset">
            <h3>Done up, it should sell for</h3>
            <span className="big">{gbp(x.done_up_value)}</span>
            <p className="small" style={{ marginTop: 8 }}>Our figure. On houses sold after improvement it landed within 15% of the sale price about two times in three. If it is 15% out either way, the profit above runs from {money(p.low)} to {money(p.high)}.</p>
            <h3 style={{ marginTop: 16 }}>Sold on the same road, same type</h3>
            {sales.length > 0 ? (
              <>
                <table><tbody>{sales.map((s, i) => <tr key={`${s.d}-${i}`}><td>{month(s.d)}</td><td>{gbp(s.p)}</td></tr>)}</tbody></table>
                <p className="small" style={{ marginTop: 8 }}>Land Registry, open-market sales since 2022. House numbers are held back with the address.</p>
              </>
            ) : <p style={{ marginTop: 8 }}>None since 2022. The figure above comes from the wider area: treat it with care.</p>}
          </div>
          <div className="inset">
            <h3>Checked, and not yet</h3>
            <ul className="ticks">{checks.map(([ok, what, note]) => <li key={what}><b className={ok ? undefined : "no"}>{ok ? "✓" : "—"}</b><span>{what}<div className="small">{note}</div></span></li>)}</ul>
          </div>
        </div>
        <div><h3>What the photos show</h3><ul className="reasons">{seen.map((t, i) => <li key={`${i}-${t}`}>{cap(t)}</li>)}</ul></div>
        {watch.length > 0 && <div><h3>Watch for</h3><ul className="reasons">{watch.map((t, i) => <li key={`${i}-${t}`}>{cap(t)}</li>)}</ul></div>}
        <p className="small">These figures are estimates from public records, the selling agent&apos;s own photos and past sales. They are not a valuation and not advice. View the house and read the legal pack before you commit. The address is released on signature of the sourcing agreement and is for the named buyer only.</p>
      </article>
    </div>
  );
}
