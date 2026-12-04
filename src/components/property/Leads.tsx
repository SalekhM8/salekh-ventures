"use client";

/* The Leads tab: the approved mock-up. On the left the filters, the list a page at a time, the Letters box and what
   the two ratings mean; on the right the sheet of whichever house is chosen. Choosing a row loads it into the panel
   without leaving the page; on a narrow screen the two stack and the page scrolls to the sheet.

   The list is the runner's own, in its own order (best first), fifty at a time. "For sale" and "Auction" are told
   apart here, from the kind of price each house for sale carries, because the runner files both as for sale.

   Read from, and done through, the site's own proxy. Nothing here can send anything by itself. */

import { useCallback, useEffect, useRef, useState } from "react";
import { BatchPanel } from "./Cards";
import { api, cap, count, dayOf, gbp, isId, kindOf, place, plural, Seg, standing, why, type Batch, type BatchLine, type House, type LeadCounts, type LeadRow, type Role } from "./common";
import { HouseSheet } from "./LeadSheet";

type Kind = "all" | "sale" | "auc" | "off";
/** The leads; the short list (houses with a full costed sheet); or the leads no longer on the list. */
type View = "leads" | "short" | "gone";
type Sort = "rank" | "room" | "value";
interface Filter { kind: Kind; sell: string; profit: string; council: string; sort: Sort; q: string; view: View }
const EMPTY: Filter = { kind: "all", sell: "", profit: "", council: "", sort: "rank", q: "", view: "leads" };
interface Page { leads: LeadRow[]; total: number; page: number; per: number; pages: number }
interface Shown { rows: RowView[]; total: number; pages: number; page: number; key?: string }
interface RowView { id: string; address: string; kind: ["g" | "w" | "q", string]; about: string; line: string; sell: number | null; profit: number | null }
const PER = 50;
const KINDS = [["all", "All"], ["sale", "For sale"], ["auc", "Auction"], ["off", "Off market"]] as const;
const TYPE: Record<string, string> = { T: "Terraced", S: "Semi-detached", D: "Detached" };
/** What the proxy passes on as a search: letters, digits and a little punctuation. */
const clean = (q: string) => q.replace(/[^\p{L}\p{N} .,'&()/-]+/gu, " ").trim().slice(0, 80);

/** The filter as the runner takes it, without the market (which is decided by the chosen kind). */
function base(f: Filter): Record<string, string> {
  const q: Record<string, string> = {};
  if (f.sell) q.sell = f.sell;
  if (f.profit) q.profit = f.profit;
  if (f.council) q.council = f.council;
  if (clean(f.q)) q.q = clean(f.q);
  if (f.view === "gone") q.list = "off";
  return q;
}
/** The same, with the order the list is read in. */
function asked(f: Filter): Record<string, string> {
  return f.sort === "rank" ? base(f) : { ...base(f), sort: f.sort };
}

function leadRow(l: LeadRow): RowView {
  const state = standing(l.open, l.decision);
  const price = l.price !== null ? `${l.priceKind === "auction guide" ? "Guide" : "Asking"} ${gbp(l.price)}` : null;
  // The money line, as the mock-up has it: for sale, the price and the most to pay; not for sale, the most to pay from heavy works to light.
  const low = l.mostToPayLow ?? null, high = l.mostToPayHigh ?? null;
  const money = price !== null ? (typeof l.mostToPay === "number" ? `${price} · most to pay ${gbp(l.mostToPay)}` : price)
    : low !== null && high !== null ? (low === high ? `Most to pay ${gbp(high)}` : `Most to pay ${gbp(low)} to ${gbp(high)}`) : "Not valued yet";
  return {
    id: l.id, address: `${l.address}, ${l.postcode}`, kind: kindOf(l.market, l.priceKind), about: [l.type ? cap(l.type) : null, l.floorArea ? `${Math.round(l.floorArea)} m²` : null].filter(Boolean).join(" · "),
    line: !l.onList ? [price, "No longer on your list"].filter(Boolean).join(" · ") : state ? [price, state].filter(Boolean).join(" · ") : money,
    sell: l.sellRating, profit: l.profitRating,
  };
}
function houseRow(h: House): RowView {
  const play = h.sheet.plays.find((p) => p.name === h.sheet.best) ?? h.sheet.plays[0];
  const state = standing(h.open, h.decision?.decision ?? null);
  return {
    id: h.id, address: `${h.address}, ${h.postcode}`, kind: kindOf(h.market, h.priceKind), about: [TYPE[h.sheet.type] ?? h.sheet.type, h.sheet.fa ? `${Math.round(h.sheet.fa)} m²` : null].filter(Boolean).join(" · "),
    line: [`${h.market === "on" ? "Asking" : "Worth"} ${gbp(h.price)}`, play ? `most to pay ${gbp(play.max_price)}` : null, state].filter(Boolean).join(" · "),
    sell: h.sheet.sell_rating ?? null, profit: h.sheet.profit_rating ?? null,
  };
}

/** What the two ratings mean: the list's own note when it carries one, and otherwise the standing key. */
const SELL_KEY: [string, number][] = [
  ["For sale now.", 5], ["A sale certificate lodged in the last 12 months and no sale registered since.", 4],
  ["A sale that fell through one to three years ago, an estate notice, or several strong signs together.", 3], ["An older failed sale, or in the top 1% of its council on the selling signs.", 2], ["No sign.", 1],
];
const PROFIT_KEY: [string, number][] = [
  ["Photos read, house number confirmed, three or more sales on its own street, and it clears your return even if the works run a level heavier.", 5],
  ["Photos read and it clears your return.", 4],
  ["For sale: it works on the numbers, but nobody has looked inside yet. Not for sale: a run-down certificate, a landlord, or more than one failed sale. A house not for sale pays only well under what it is worth today, and never rates above this.", 3],
  ["Fits your brief. Nothing more is known.", 2], ["The evidence is against it.", 1],
];
const Key = ({ rows }: { rows: [string, number][] }) => <table className="key"><tbody>{rows.map(([text, n]) => <tr key={n}><td>{text}</td><td>{n}</td></tr>)}</tbody></table>;

/**
 * `house` / `openHouse`: the house in the panel, and choosing another. `batchId` / `openBatch`: letters prepared together,
 * which take the panel while they are read. `turn`: goes up when something elsewhere changed what the list shows.
 * `active`: whether this tab is the one on screen (the list is kept while another is).
 */
export function Leads({ role, counts, houses, ratingsNote, dryRun, active, turn, house, openHouse, batchId, openBatch, changed, startOnShortList = false, openTalk }: {
  role: Role; counts: LeadCounts | null; houses: House[]; ratingsNote: string | null; dryRun: boolean; active: boolean; turn: number;
  house: string | null; openHouse: (id: string | null, byHand: boolean) => void; batchId: string | null; openBatch: (id: string | null) => void; changed: () => void; startOnShortList?: boolean; openTalk: (id: string) => void;
}) {
  const leads = counts ? counts.total + counts.offList : 0;
  const [filter, setFilter] = useState<Filter>({ ...EMPTY, view: startOnShortList ? "short" : "leads" });
  const [typed, setTyped] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Shown | null>(null);
  const [problem, setProblem] = useState("");
  const [ready, setReady] = useState<number | null>(null);
  const [n, setN] = useState("20");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const [batch, setBatch] = useState<Batch | null>(null);
  const [earlier, setEarlier] = useState<BatchLine[]>([]);
  // Every house for sale that matches, kept while the filters stand: "For sale" and "Auction" are both cut from it.
  const forSale = useRef<{ key: string; rows: LeadRow[] } | null>(null);
  // With no leads at all the room has its short list and nothing else.
  const view: View = counts !== null && leads === 0 && houses.length > 0 ? "short" : filter.view;
  const query = JSON.stringify([asked({ ...filter, view }), filter.kind, view, page, turn]);
  // The filters alone, without the page: when they change, the house in the panel has to belong to the new list.
  const filterKey = JSON.stringify([asked({ ...filter, view }), filter.kind, view]);

  const fetchRows = useCallback(async (f: Filter, at: number, stamp: number): Promise<Shown | null> => {
    const q = asked(f);
    if (f.kind === "sale" || f.kind === "auc") {
      const key = JSON.stringify([q, stamp]);
      if (forSale.current?.key !== key) {
        const all: LeadRow[] = [];
        for (let p = 1; p <= 100; p += 1) {
          const r = await api<Page>("GET", `leads?${new URLSearchParams({ ...q, market: "on", per: "200", page: String(p) })}`);
          if (!r.ok) return null;
          all.push(...r.body.leads);
          if (p >= r.body.pages) break;
        }
        forSale.current = { key, rows: all };
      }
      const mine = forSale.current.rows.filter((l) => (l.priceKind === "auction guide") === (f.kind === "auc"));
      return { rows: mine.slice((at - 1) * PER, at * PER).map(leadRow), total: mine.length, pages: Math.max(1, Math.ceil(mine.length / PER)), page: at };
    }
    const r = await api<Page>("GET", `leads?${new URLSearchParams({ ...q, ...(f.kind === "off" ? { market: "off" } : {}), ...(at > 1 ? { page: String(at) } : {}) })}`);
    return r.ok ? { rows: r.body.leads.map(leadRow), total: r.body.total, pages: r.body.pages, page: r.body.page } : null;
  }, []);

  useEffect(() => {
    if (view === "short") return;
    let live = true;
    void fetchRows({ ...filter, view }, page, turn).then((r) => {
      if (!live) return;
      if (r) { setData({ ...r, key: filterKey }); setProblem(""); } else setProblem("Your leads could not be loaded just now. Try again in a moment.");
    });
    return () => { live = false; };
    // `query` stands for the filter, the page and the turn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, fetchRows]);

  // How many houses in this view are ready for a letter: not for sale, a letter is the next step for them, and none has
  // been written to them yet (nor passed on, nor without a house number). The runner counts them by the same rule it prepares by.
  const lettersFor = view === "leads" && (filter.kind === "all" || filter.kind === "off");
  const readyQuery = lettersFor ? new URLSearchParams({ ...base(filter), ready: "letter", next: "Send a letter", per: "1" }).toString() : "";
  useEffect(() => {
    if (!readyQuery) return;
    let live = true;
    void api<Page>("GET", `leads?${readyQuery}`).then((r) => { if (live) setReady(r.ok ? r.body.total : null); });
    return () => { live = false; };
  }, [readyQuery, turn]);
  const fetchEarlier = useCallback(() => api<{ batches: BatchLine[] }>("GET", "letter-batches"), []);
  useEffect(() => {
    let live = true;
    void fetchEarlier().then((r) => { if (live && r.ok) setEarlier(r.body.batches); });
    return () => { live = false; };
  }, [fetchEarlier, turn]);
  // Letters prepared together that were linked to, or opened from another tab, are fetched and shown in the panel.
  useEffect(() => {
    if (!batchId || batch?.id === batchId) return;
    let live = true;
    void api<{ batch: Batch }>("GET", `letter-batches/${batchId}`).then((r) => { if (live && r.ok) setBatch(r.body.batch); });
    return () => { live = false; };
  }, [batchId, batch?.id]);

  // The short list is small and already here: it is filtered on the spot.
  const short: Shown | null = view !== "short" ? null : (() => {
    const q = typed.trim().toLowerCase();
    const mine = houses.filter((h) => (filter.kind === "all" || (filter.kind === "sale" && h.market === "on") || (filter.kind === "off" && h.market === "off"))
      && (!filter.sell || (h.sheet.sell_rating ?? 0) >= Number(filter.sell)) && (!filter.profit || (h.sheet.profit_rating ?? 0) >= Number(filter.profit))
      && (!q || `${h.address}, ${h.postcode}`.toLowerCase().includes(q)));
    return { rows: mine.slice((page - 1) * PER, page * PER).map(houseRow), total: mine.length, pages: Math.max(1, Math.ceil(mine.length / PER)), page };
  })();
  const shown = view === "short" ? short : data;

  // Nothing chosen yet: the first house of the list is put in the panel, as the mock-up opens.
  const first = shown?.rows[0]?.id ?? null;
  useEffect(() => {
    if (first && !house && !batchId) openHouse(first, false);
  }, [first, house, batchId, openHouse]);

  // The filters changed and the list that came back does not hold the house in the panel: the panel takes the first of
  // the new list (or empties), so that what is on the right is always one of the houses on the left.
  const shownKey = view === "short" ? filterKey : data?.key ?? null;
  const seenKey = useRef<string | null>(null);
  useEffect(() => {
    if (!shown || !shownKey) return;
    if (seenKey.current === null) { seenKey.current = shownKey; return; }
    if (seenKey.current === shownKey) return;
    seenKey.current = shownKey;
    if (batchId) return;
    if (!shown.rows.some((r) => r.id === house)) openHouse(shown.rows[0]?.id ?? null, false);
  }, [shown, shownKey, house, batchId, openHouse]);

  // A house or letters that were linked to: on a narrow screen the page goes to them, as it does when a row is chosen.
  const linked = useRef(house !== null || batchId !== null);
  const there = shown !== null && (batchId ? batch !== null : true);
  useEffect(() => {
    if (!linked.current || !there || !active) return;
    linked.current = false;
    if (window.matchMedia("(max-width:900px)").matches) requestAnimationFrame(() => document.getElementById("card")?.scrollIntoView({ block: "start" }));
  }, [there, active]);

  const set = (change: Partial<Filter>) => { setFilter({ ...filter, view, ...change }); setPage(1); };
  // The search waits for a pause in the typing before it asks.
  useEffect(() => {
    if (typed === filter.q) return;
    const t = setTimeout(() => { setFilter((f) => ({ ...f, q: typed })); setPage(1); }, 300);
    return () => clearTimeout(t);
  }, [typed, filter.q]);
  const choose = (id: string) => {
    if (batch) { setBatch(null); openBatch(null); }
    openHouse(id, true);
    if (window.matchMedia("(max-width:900px)").matches) requestAnimationFrame(() => document.getElementById("card")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };
  const closeBatch = () => { setBatch(null); openBatch(null); void fetchEarlier().then((r) => { if (r.ok) setEarlier(r.body.batches); }); };
  const showBatch = async (id: string) => {
    setBusy(true); setSaid("");
    const r = await api<{ batch: Batch }>("GET", `letter-batches/${id}`);
    setBusy(false);
    if (!r.ok) return setSaid(why(r.body.reason ?? "x"));
    setBatch(r.body.batch); openBatch(id);
    if (window.matchMedia("(max-width:900px)").matches) requestAnimationFrame(() => document.getElementById("card")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };
  const prepare = async () => {
    const asked = Number(n);
    if (!Number.isInteger(asked) || asked < 1 || asked > 200) return setSaid("Give a number of letters from 1 to 200.");
    setBusy(true); setSaid("");
    // Letters go only to houses that are not for sale and are on the list: the runner holds to that whatever is shown.
    const r = await api<{ batch: Batch }>("POST", "letter-batches", { n: asked, filter: { ...base({ ...filter, view: "leads" }), next: "Send a letter" } });
    setBusy(false);
    if (!r.ok) return setSaid(r.status === 422 ? "Letters could not be prepared for this view." : why(r.body.reason));
    setBatch(r.body.batch); openBatch(r.body.batch.id);
    changed();
    if (window.matchMedia("(max-width:900px)").matches) requestAnimationFrame(() => document.getElementById("card")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };

  const from = shown && shown.total > 0 ? (shown.page - 1) * PER + 1 : 0;
  const to = shown ? Math.min(shown.total, shown.page * PER) : 0;
  const range = shown && shown.total > 0 ? (shown.total > PER ? `Showing ${count(from)} to ${count(to)}.` : "") : "";
  const tally = !shown ? "" : shown.total === 0 ? ""
    : view === "short" ? `${plural(shown.total, "house")} with a full costed sheet. ${range}`
    : view === "gone" ? `${plural(shown.total, "house")} no longer on your list. ${range}`
    : clean(filter.q) ? `${count(shown.total)} found. ${range}`
    : `${plural(shown.total, "house")} here, ${filter.sort === "room" ? "most room under the price first" : filter.sort === "value" ? "highest done-up value first" : "best first"}. ${range}`;
  const waiting = earlier.filter((b) => b.count > 0 && b.id !== batch?.id);
  const r = lettersFor ? (ready ?? 0) : 0;

  return (
    <section className="two" hidden={!active}>
      <div className="side">
        <div className="filters">
          <Seg items={KINDS} value={filter.kind} onChange={(kind) => set({ kind })} label="Which houses" watch={active} />
          <div className="pair">
            <select aria-label="Likely to sell" value={filter.sell} onChange={(e) => set({ sell: e.target.value })}><option value="">Likely to sell: any</option><option value="5">5 only</option><option value="4">4 and up</option><option value="3">3 and up</option></select>
            <select aria-label="Profit" value={filter.profit} onChange={(e) => set({ profit: e.target.value })}><option value="">Profit: any</option><option value="4">4 and up</option><option value="3">3 and up</option><option value="2">2 and up</option></select>
          </div>
          {view !== "short" && (
            <div className="pair">
              {counts && counts.councils.length > 1 && <select aria-label="Council" value={filter.council} onChange={(e) => set({ council: e.target.value })}><option value="">All councils</option>{counts.councils.map((c) => <option key={c.council} value={c.council}>{place(c.council)}</option>)}</select>}
              <select aria-label="Sort" value={filter.sort} onChange={(e) => set({ sort: e.target.value as Sort })}><option value="rank">Best first</option><option value="room">Most room under the price</option><option value="value">Highest done-up value</option></select>
            </div>
          )}
          <form style={{ width: "100%" }} onSubmit={(e) => { e.preventDefault(); set({ q: typed }); }}>
            <input type="search" autoComplete="off" placeholder="Find a street or postcode" aria-label="Find a street or postcode" value={typed} onChange={(e) => setTyped(e.target.value.slice(0, 80))} />
          </form>
        </div>
        <div className="glass" style={{ padding: 10 }}>
          <div className="list" role="list">
            {problem && view !== "short" ? <p className="small" role="alert" style={{ padding: 8 }}>{problem}</p>
              : !shown ? <p className="small" style={{ padding: 8 }}>Loading your leads…</p>
              : shown.rows.length === 0 ? <p className="small" style={{ padding: 8 }}>No houses match.</p>
              : shown.rows.map((x) => (
                <button key={x.id} type="button" className="row" role="listitem" aria-current={!batch && house === x.id} onClick={() => choose(x.id)}>
                  <span style={{ minWidth: 0 }}>
                    <span className="addr">{x.address}</span>
                    <span className="meta one"><span className={`pill ${x.kind[0]}`}>{x.kind[1]}</span>{x.about}</span>
                    <span className="meta">{x.line}</span>
                  </span>
                  {(x.sell !== null || x.profit !== null) && (
                    <span className="rate">
                      {x.sell !== null && <span><b className="score">{x.sell}</b><i>Sell</i></span>}
                      {x.profit !== null && <span><b className="score">{x.profit}</b><i>Profit</i></span>}
                    </span>
                  )}
                </button>
              ))}
          </div>
          {tally && <p className="small" style={{ margin: "10px 8px 4px" }}>{tally.trim()}</p>}
          {shown && shown.pages > 1 && (
            <div className="actions" style={{ margin: "8px 8px 6px", gap: 18 }}>
              <button type="button" className="linkbtn" disabled={shown.page <= 1} onClick={() => setPage(shown.page - 1)}>Previous</button>
              <button type="button" className="linkbtn" disabled={shown.page >= shown.pages} onClick={() => setPage(shown.page + 1)}>Next</button>
            </div>
          )}
          {view !== "leads" && leads > 0 && <p style={{ margin: "8px 8px 6px" }}><button type="button" className="linkbtn" onClick={() => { setFilter(EMPTY); setTyped(""); setPage(1); }}>Back to all your leads</button></p>}
        </div>

        {view === "leads" && counts && counts.markets.off > 0 && (
          <div className="glass" style={{ padding: "20px 22px", display: "grid", gap: 12 }}>
            <h3>Letters</h3>
            <p>{r > 0 ? <><b>{count(r)}</b> {r === 1 ? "house" : "houses"} in this view {r === 1 ? "is" : "are"} ready for a letter.</> : "No house in this view is waiting for a letter."}</p>
            <div className="actions" style={{ flexWrap: "nowrap" }}>
              <input aria-label="How many letters to prepare" inputMode="numeric" style={{ width: 64, flex: "0 0 64px" }} value={n} disabled={r === 0} onChange={(e) => setN(e.target.value.replace(/\D/g, "").slice(0, 3))} />
              <button type="button" className="btn primary" style={{ paddingInline: 14, whiteSpace: "nowrap" }} disabled={busy || r === 0 || !n} onClick={prepare}>{busy ? "Preparing…" : "Prepare letters for this view"}</button>
            </div>
            <p className="small">Each letter goes to The Owner. You read them and say yes before any is posted. Up to 200 at a time, best first.</p>
            {said && <p role="alert"><b>{said}</b></p>}
            {waiting.map((b) => <p key={b.id} className="small">{cap(plural(b.count, "letter"))} prepared on {dayOf(b.createdAt)} {b.count === 1 ? "is" : "are"} ready for your yes. <button type="button" className="linkbtn" style={{ fontSize: "inherit" }} disabled={busy} onClick={() => showBatch(b.id)}>Read them</button></p>)}
          </div>
        )}

        {view === "leads" && (houses.length > 0 || (counts?.offList ?? 0) > 0) && (
          <div className="glass" style={{ padding: "20px 22px", display: "grid", gap: 10 }}>
            {houses.length > 0 && <><h3>Short list</h3><p>{plural(houses.length, "house")} {houses.length === 1 ? "has" : "have"} a full costed sheet. <button type="button" className="linkbtn" style={{ fontSize: "inherit" }} onClick={() => { setFilter({ ...EMPTY, view: "short" }); setTyped(""); setPage(1); }}>Show them</button></p></>}
            {(counts?.offList ?? 0) > 0 && <><h3 style={houses.length > 0 ? { marginTop: 6 } : undefined}>No longer on your list</h3><p>{plural(counts?.offList ?? 0, "house")} you were shown before. <button type="button" className="linkbtn" style={{ fontSize: "inherit" }} onClick={() => { setFilter({ ...EMPTY, view: "gone" }); setTyped(""); setPage(1); }}>Show them</button></p></>}
          </div>
        )}

        <details className="glass" style={{ padding: "16px 22px" }}>
          <summary>What the two ratings mean</summary>
          {ratingsNote ? <p className="small" style={{ marginTop: 14 }}>{ratingsNote}</p> : (
            <>
              <h3 style={{ marginTop: 14 }}>Likely to sell</h3>
              <Key rows={SELL_KEY} />
              <h3 style={{ marginTop: 14 }}>Profit, to refurbish and sell</h3>
              <Key rows={PROFIT_KEY} />
            </>
          )}
        </details>
      </div>

      {batch ? <BatchPanel batch={batch} role={role} open={(id) => { closeBatch(); openHouse(id, true); }} changed={(b) => { setBatch(b); changed(); }} close={closeBatch} />
        : isId(house) ? <HouseSheet key={house} id={house} role={role} dryRun={dryRun} changed={changed} openTalk={openTalk} />
        : <article className="glass sheet" id="card" aria-live="polite"><p className="small">Choose a house on the left.</p></article>}
    </section>
  );
}
