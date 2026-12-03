"use client";

/* The leads: every house in the client's area, each one rated, best first. A board of how many there are for each
   pair of ratings (tap a number to see those), the filters, and the list a page at a time. Below the filters, for
   houses that are not for sale: preparing letters to "The Owner" for the best of what is shown, which the client is
   shown (the count, the first three in full, the wording) before one yes covers them all.

   Read from, and done through, the site's own proxy. Nothing here can send anything by itself. */

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, cap, count, gbp, Ratings, statusLine, why, type LeadCounts, type LeadRow, type Role } from "./common";

interface Filter { market: "" | "on" | "off"; sell: string; profit: string; cell: { sell: number; profit: number } | null; council: string; next: string; q: string; decided: string; list: "on" | "off" }
const EMPTY: Filter = { market: "", sell: "", profit: "", cell: null, council: "", next: "", q: "", decided: "", list: "on" };
interface Page { leads: LeadRow[]; total: number; page: number; per: number; pages: number }

/** The filter as the runner takes it. A cell of the board is exact ratings; the two choosers are "at least". */
function asQuery(f: Filter): Record<string, string> {
  const q: Record<string, string> = {};
  if (f.market) q.market = f.market;
  if (f.cell) { q.sell_is = String(f.cell.sell); q.profit_is = String(f.cell.profit); }
  else { if (f.sell) q.sell = f.sell; if (f.profit) q.profit = f.profit; }
  if (f.council) q.council = f.council;
  if (f.next) q.next = f.next;
  if (f.q.trim()) q.q = f.q.trim();
  if (f.decided) q.decided = f.decided;
  if (f.list === "off") q.list = "off";
  return q;
}

const AT_LEAST: [string, string][] = [["", "Any"], ["5", "5 of 5"], ["4", "4 or more"], ["3", "3 or more"], ["2", "2 or more"]];
const DECIDED: [string, string][] = [["", "Any"], ["undecided", "Not decided yet"], ["interested", "Interested"], ["pass", "Passed"]];

/** How many leads there are for each pair of ratings, for sale and not. A number is a button: it shows those leads. */
function Board({ counts, filter, pick }: { counts: LeadCounts; filter: Filter; pick: (market: "on" | "off", cell: { sell: number; profit: number } | null) => void }) {
  const profits = [5, 4, 3, 2, 1].filter((p) => counts.cells.some((c) => c.profit === p));
  const groups: ["on" | "off", string][] = [["on", "For sale"], ["off", "Not for sale"]];
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <p className="label">Your leads by rating</p>
      <p className="small" style={{ marginTop: 4 }}>Each row is a likely-to-sell rating and each column a profit rating, out of 5. Press a number to see those leads.</p>
      <div className="two">
        {groups.filter(([m]) => counts.markets[m] > 0).map(([m, label]) => {
          const cells = counts.cells.filter((c) => c.market === m);
          const sells = [5, 4, 3, 2, 1].filter((s) => cells.some((c) => c.sell === s));
          return (
            <div key={m}>
              <button type="button" className="link" onClick={() => pick(m, null)}>{label}: {count(counts.markets[m])}</button>
              <table style={{ marginTop: 6 }}>
                <tbody>
                  <tr><td className="small">Likely to sell</td>{profits.map((p, i) => <td key={p} className="r small" style={{ paddingLeft: 8 }}>{i === 0 ? `Profit ${p}` : p}</td>)}</tr>
                  {sells.map((s) => (
                    <tr key={s}>
                      <td><b>{s}</b> <span className="small">of 5</span></td>
                      {profits.map((p) => {
                        const n = cells.find((c) => c.sell === s && c.profit === p)?.n ?? 0;
                        const on = filter.market === m && filter.cell?.sell === s && filter.cell?.profit === p;
                        return <td key={p} className="r" style={{ paddingLeft: 8 }}>{n > 0 ? <button type="button" className="link" aria-pressed={on} aria-label={`${label}, likely to sell ${s}, profit ${p}: ${count(n)} leads`} style={{ fontWeight: on ? 700 : 400 }} onClick={() => pick(m, { sell: s, profit: p })}>{count(n)}</button> : <span className="small">0</span>}</td>;
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function LeadCard({ l, open }: { l: LeadRow; open: () => void }) {
  const [tone, line] = statusLine(l.open, l.decision);
  const meta = [l.market === "on" ? "For sale" : "Not for sale", l.type, l.floorArea ? `${l.floorArea} m²` : null].filter(Boolean).join(" · ");
  return (
    <li className="card">
      <div className="head">
        <div style={{ minWidth: 0 }}>
          <div className="addr">{l.address}, {l.postcode}</div>
          <div className="small" style={{ marginTop: 4 }}>{meta}</div>
        </div>
        {l.price !== null && <div style={{ textAlign: "right" }}><div className="price">{gbp(l.price)}</div><div className="small">{l.priceKind ?? "asking"}</div></div>}
      </div>
      <Ratings sell={l.sellRating} profit={l.profitRating} />
      <p className="small" style={{ marginTop: 10, color: "var(--muted)" }}>{l.onList ? (l.next === "None" ? "No next step suggested" : `Next: ${l.next.toLowerCase()}`) : "No longer on your list"}{l.hasSheet ? " · has a full costed sheet" : ""}</p>
      <div className="head" style={{ marginTop: 12, alignItems: "center" }}>
        <span className={`state ${tone}`}>{line}</span>
        <button type="button" className="pill s" onClick={open}>Open</button>
      </div>
    </li>
  );
}

// ---- letters prepared together ----

interface BatchLetter { id: string; propertyId: string; status: string; recipient: string[]; body: string; payloadHash: string | null }
interface Batch {
  id: string; asked: number; prepared: number; stopped: string | null; count: number; first: BatchLetter[];
  template: { body: string; closing: string; smallPrint: string; privacySupplied: boolean }; shownHash: string;
  standing: { waiting: number; approved: number; approvedNotSent: number; posted: number; failed: number; setAside: number; held: number };
  decidedAt: string | null; mode: "dry_run" | "live";
}
interface BatchResult { yes: number; posted: number; approvedNotSent: number; waiting: number; waitingFor: Record<string, number>; refused: number; refusedFor: Record<string, number>; note: string | null }
const letters = (n: number) => `${count(n)} ${n === 1 ? "letter" : "letters"}`;

/** What one press of the yes did, in plain words. */
function outcome(r: BatchResult): string[] {
  const lines = [`Your yes was recorded on ${letters(r.yes)}.`];
  if (r.posted > 0) lines.push(`${cap(letters(r.posted))} ${r.posted === 1 ? "was" : "were"} posted.`);
  if (r.note) lines.push(r.note);
  for (const [reason, n] of Object.entries(r.waitingFor)) lines.push(`${cap(letters(n))} ${n === 1 ? "waits" : "wait"} with your yes: ${reason === "cap_exceeded" ? "today's limit for letters has been reached. Press the button again tomorrow, and those still within a day of being prepared will go" : why(reason)}`);
  for (const [reason, n] of Object.entries(r.refusedFor)) lines.push(`${cap(letters(n))} could not be approved: ${why(reason)}`);
  return lines;
}

/** A batch as the client must see it before saying yes: how many, the first three exactly as they would be printed, and the wording. */
function BatchCard({ batch, role, open, changed, close }: { batch: Batch; role: Role; open: (id: string) => void; changed: (b: Batch) => void; close: () => void }) {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string[]>([]);
  const dry = batch.mode === "dry_run";
  const s = batch.standing;
  const decide = async (decision: "send" | "dont_send") => {
    setBusy(true); setSaid([]);
    const r = await api<{ result: BatchResult; batch: Batch }>("POST", `letter-batches/${batch.id}/decision`, { decision, ...(decision === "send" ? { shownHash: batch.shownHash } : {}) });
    setBusy(false);
    if (!r.ok) {
      setSaid([why(r.body.reason)]);
      // What was shown is no longer what the letters are: show them again as they now stand.
      const again = await api<{ batch: Batch }>("GET", `letter-batches/${batch.id}`);
      if (again.ok) changed(again.body.batch);
      return;
    }
    setSaid(decision === "send" ? outcome(r.body.result) : ["These letters were set aside. Nothing was posted."]);
    changed(r.body.batch);
  };
  const standing = [
    s.waiting > 0 ? `${count(s.waiting)} waiting for your yes` : "", s.approved > 0 ? `${count(s.approved)} approved and not posted yet` : "", s.approvedNotSent > 0 ? `${count(s.approvedNotSent)} approved in dry run, not posted` : "",
    s.posted > 0 ? `${count(s.posted)} posted` : "", s.failed > 0 ? `${count(s.failed)} failed to post` : "", s.setAside > 0 ? `${count(s.setAside)} set aside` : "", s.held > 0 ? `${count(s.held)} that cannot wait for a yes just now` : "",
  ].filter(Boolean).join(" · ");
  return (
    <div className="card" style={{ marginTop: 12 }}>
      <div className="head" style={{ alignItems: "center" }}><p className="label">Letters prepared together</p><button type="button" className="link" onClick={close}>Close</button></div>
      <h2 style={{ marginTop: 6 }}>{batch.count > 0 ? `${cap(letters(batch.count))} to The Owner, ready for your yes.` : `${cap(letters(batch.prepared))} prepared.`}</h2>
      {standing && <p className="small" style={{ marginTop: 6 }}>{cap(standing)}.</p>}
      {batch.prepared < batch.asked && <p className="small" style={{ marginTop: 6 }}>{batch.stopped ? `Preparing stopped after ${letters(batch.prepared)}: ${why(batch.stopped)}` : `You asked for ${count(batch.asked)}. ${cap(letters(batch.prepared))} matched.`}</p>}
      {batch.count > 0 && (
        <>
          {dry && <p className="note" style={{ marginTop: 12 }}><b>Dry run.</b> Nothing will be posted. If you say yes, your yes is recorded on each letter and that is all.</p>}
          {!batch.template.privacySupplied && <p className="small" style={{ marginTop: 10 }}>The privacy wording has not been supplied. These letters carry a placeholder in its place and cannot be posted for real until the wording is agreed.</p>}
          <p className="label sec">{batch.first.length === 1 ? "The letter, exactly as it would be printed" : `The first ${batch.first.length}, exactly as they would be printed`}</p>
          {batch.first.map((l) => (
            <div key={l.id} className="panel" style={{ marginTop: 8 }}>
              <p style={{ fontSize: 14, whiteSpace: "pre-wrap" }}>{l.recipient.join("\n")}</p>
              <p style={{ marginTop: 12, fontSize: 14, whiteSpace: "pre-wrap" }}>{l.body}</p>
              <p className="small" style={{ marginTop: 12, color: "var(--muted)" }}>{batch.template.smallPrint}</p>
              <p className="small" style={{ marginTop: 10 }}><a className="link" href={`/api/house/v1/property/letters/${l.id}/pdf`} target="_blank" rel="noreferrer">See it as it would be printed</a> · <button type="button" className="link" onClick={() => open(l.propertyId)}>Open this lead</button></p>
            </div>
          ))}
          {batch.count > batch.first.length && <p className="small" style={{ marginTop: 8 }}>The other {count(batch.count - batch.first.length)} are the same letter, each to The Owner at its own house&apos;s address. Each can be read on its own lead.</p>}
          <p className="label sec">The wording they were all made from</p>
          <p style={{ marginTop: 6, fontSize: 14, whiteSpace: "pre-wrap" }}>{batch.template.body}</p>
          <div className="locked"><p className="small">Added to every letter and not yours to change here:</p><p style={{ marginTop: 6, whiteSpace: "pre-wrap" }}>{batch.template.closing}</p></div>
          <div className="row" style={{ marginTop: 14 }}>
            {role === "client" && <button type="button" className="pill k" disabled={busy} onClick={() => decide("send")}>{dry ? `Yes to these ${letters(batch.count)}` : `Yes, post these ${letters(batch.count)}`}</button>}
            {role === "client" && <button type="button" className="pill" disabled={busy} onClick={() => decide("dont_send")}>Don&apos;t post these</button>}
          </div>
          <p className="small" style={{ marginTop: 10 }}>{role === "client" ? "One yes covers every letter here, and is recorded against each one. No more go in a day than your daily limit for letters; the rest wait." : "Only the client can say yes to these."}</p>
        </>
      )}
      {said.map((line) => <p key={line} role="status" className="state" style={{ marginTop: 10 }}>{line}</p>)}
    </div>
  );
}

function LetterBatches({ role, filter, open, changed, initialBatch }: { role: Role; filter: Filter; open: (id: string) => void; changed: () => void; initialBatch: string | null }) {
  const [n, setN] = useState("20");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const [batch, setBatch] = useState<Batch | null>(null);
  const [earlier, setEarlier] = useState<{ id: string; count: number; prepared: number; createdAt: string }[]>([]);
  const fetchEarlier = useCallback(() => api<{ batches: { id: string; count: number; prepared: number; createdAt: string }[] }>("GET", "letter-batches"), []);
  useEffect(() => {
    let live = true;
    void fetchEarlier().then((r) => { if (live && r.ok) setEarlier(r.body.batches); });
    // A batch that was linked to is opened straight away, to be read.
    if (initialBatch) void api<{ batch: Batch }>("GET", `letter-batches/${initialBatch}`).then((r) => { if (live && r.ok) setBatch(r.body.batch); });
    return () => { live = false; };
  }, [fetchEarlier, initialBatch]);
  const show = async (id: string) => {
    setBusy(true); setSaid("");
    const r = await api<{ batch: Batch }>("GET", `letter-batches/${id}`);
    setBusy(false);
    if (r.ok) setBatch(r.body.batch); else setSaid(why(r.body.reason ?? "x"));
  };
  const prepare = async () => {
    const asked = Number(n);
    if (!Number.isInteger(asked) || asked < 1 || asked > 200) return setSaid("Give a number of letters from 1 to 200.");
    setBusy(true); setSaid("");
    // Letters go only to houses that are not for sale and are on the list: the runner holds to that whatever is shown, so neither is sent.
    const rest = Object.fromEntries(Object.entries(asQuery(filter)).filter(([name]) => name !== "market" && name !== "list"));
    const r = await api<{ batch: Batch }>("POST", "letter-batches", { n: asked, filter: rest });
    setBusy(false);
    if (!r.ok) return setSaid(r.status === 422 ? "Letters could not be prepared for that filter." : why(r.body.reason));
    setBatch(r.body.batch);
    changed();
    const again = await fetchEarlier();
    if (again.ok) setEarlier(again.body.batches);
  };
  const waiting = earlier.filter((b) => b.count > 0 && b.id !== batch?.id);
  return (
    <>
      <div className="card" style={{ marginTop: 16 }}>
        <p className="label">Letters to owners</p>
        <p style={{ marginTop: 6, fontSize: 14 }}>Prepare a letter to The Owner for the best-rated leads shown here that are not for sale, that you have not passed on and that have not had a letter. You are shown how many, the first three in full and the wording before anything is approved.</p>
        <label className="flabel" htmlFor="batch-n">How many letters (200 at most)</label>
        <div className="row" style={{ alignItems: "center" }}>
          <input id="batch-n" className="field" style={{ maxWidth: 120 }} inputMode="numeric" value={n} onChange={(e) => setN(e.target.value.replace(/\D/g, "").slice(0, 3))} />
          <button type="button" className="pill s k" disabled={busy || !n} onClick={prepare}>{busy ? "Working…" : "Prepare letters"}</button>
        </div>
        {said && <p role="alert" className="state failed" style={{ marginTop: 10 }}>{said}</p>}
        {waiting.map((b) => <p key={b.id} className="small" style={{ marginTop: 10 }}>{cap(letters(b.count))} prepared on {new Date(b.createdAt).toLocaleDateString("en-GB", { day: "numeric", month: "long" })} {b.count === 1 ? "is" : "are"} ready for your yes. <button type="button" className="link" disabled={busy} onClick={() => show(b.id)}>Read them</button></p>)}
      </div>
      {batch && <BatchCard batch={batch} role={role} open={open} changed={(b) => { setBatch(b); changed(); }} close={() => { setBatch(null); void fetchEarlier().then((r) => { if (r.ok) setEarlier(r.body.batches); }); }} />}
    </>
  );
}

/**
 * `open`: open one lead. `changed`: something was done that the counts or the list above may show. `afterBoard`: what
 * the room puts under the counts board (the viewings coming up). `initialBatch`: a batch of letters to open straight away.
 */
export function Leads({ role, counts, open, changed, afterBoard = null, initialBatch = null }: { role: Role; counts: LeadCounts; open: (id: string) => void; changed: () => void; afterBoard?: ReactNode; initialBatch?: string | null }) {
  const [filter, setFilter] = useState<Filter>(EMPTY);
  const [typed, setTyped] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Page | null>(null);
  const [problem, setProblem] = useState("");
  const [turn, setTurn] = useState(0);
  const query = new URLSearchParams({ ...asQuery(filter), ...(page > 1 ? { page: String(page) } : {}) }).toString();
  useEffect(() => {
    let live = true;
    void api<Page>("GET", `leads${query ? `?${query}` : ""}`).then((r) => {
      if (!live) return;
      if (r.ok) { setData(r.body); setProblem(""); } else setProblem("Your leads could not be loaded just now. Try again in a moment.");
    });
    return () => { live = false; };
  }, [query, turn]);
  const set = (change: Partial<Filter>) => { setFilter({ ...filter, ...change }); setPage(1); };
  const filtered = JSON.stringify(filter) !== JSON.stringify(EMPTY);
  const markets: ["" | "on" | "off", string, number][] = [["", "All", counts.total], ["on", "For sale", counts.markets.on], ["off", "Not for sale", counts.markets.off]];
  const choose = (id: string, label: string, value: string, options: [string, string][], change: (v: string) => void) => (
    <div style={{ flex: "1 1 150px", minWidth: 0 }}>
      <label className="flabel" htmlFor={id} style={{ marginTop: 0 }}>{label}</label>
      <select id={id} className="field" value={value} onChange={(e) => change(e.target.value)}>{options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}</select>
    </div>
  );
  return (
    <>
      <Board counts={counts} filter={filter} pick={(market, cell) => { setFilter({ ...EMPTY, market, cell }); setTyped(""); setPage(1); }} />
      {afterBoard}
      <div className="filters">
        {markets.map(([id, label, n]) => <button key={id} type="button" className={`pill s${filter.list === "on" && filter.market === id ? " k" : ""}`} onClick={() => set({ market: id, list: "on" })}>{label} {count(n)}</button>)}
        {counts.offList > 0 && <button type="button" className={`pill s${filter.list === "off" ? " k" : ""}`} onClick={() => set({ ...EMPTY, list: "off" })}>No longer on your list {count(counts.offList)}</button>}
      </div>
      <div className="filters">
        {counts.next.filter((x) => x.next !== "None").map((x) => <button key={x.next} type="button" aria-pressed={filter.next === x.next} className={`pill s${filter.next === x.next ? " k" : ""}`} onClick={() => set({ next: filter.next === x.next ? "" : x.next })}>{x.next} {count(x.n)}</button>)}
      </div>
      <form className="row" style={{ marginTop: 14, alignItems: "flex-end" }} onSubmit={(e) => { e.preventDefault(); set({ q: typed }); }}>
        {choose("f-sell", "Likely to sell", filter.cell ? "" : filter.sell, AT_LEAST, (v) => set({ sell: v, cell: null }))}
        {choose("f-profit", "Profit", filter.cell ? "" : filter.profit, AT_LEAST, (v) => set({ profit: v, cell: null }))}
        {counts.councils.length > 1 && choose("f-council", "Council", filter.council, [["", "Any"], ...counts.councils.map((c): [string, string] => [c.council, c.council])], (v) => set({ council: v }))}
        {choose("f-decided", "Your decision", filter.decided, DECIDED, (v) => set({ decided: v }))}
        <div style={{ flex: "2 1 220px", minWidth: 0 }}>
          <label className="flabel" htmlFor="f-q" style={{ marginTop: 0 }}>Street or postcode</label>
          <div className="row" style={{ flexWrap: "nowrap" }}>
            <input id="f-q" className="field" value={typed} onChange={(e) => setTyped(e.target.value.slice(0, 80))} />
            <button type="submit" className="pill s" style={{ minHeight: 44 }}>Search</button>
          </div>
        </div>
      </form>
      {filter.cell && <p className="small" style={{ marginTop: 10 }}>Showing likely to sell {filter.cell.sell} of 5 and profit {filter.cell.profit} of 5 exactly.</p>}
      {filtered && <p style={{ marginTop: 8 }}><button type="button" className="link" onClick={() => { setFilter(EMPTY); setTyped(""); setPage(1); }}>Clear the filters</button></p>}

      {filter.market !== "on" && filter.list === "on" && counts.markets.off > 0 && <LetterBatches role={role} filter={filter} open={open} changed={() => { setTurn((t) => t + 1); changed(); }} initialBatch={initialBatch} />}

      {problem ? <p className="lede" role="alert">{problem}</p> : !data ? <p className="small" style={{ marginTop: 18 }}>Loading your leads…</p> : (
        <>
          <p className="label" style={{ marginTop: 22 }}>{data.total === 0 ? "No leads match" : `${count(data.total)} ${data.total === 1 ? "lead" : "leads"}, best first`}</p>
          <ul className="grid c2" style={{ marginTop: 8 }}>{data.leads.map((l) => <LeadCard key={l.id} l={l} open={() => open(l.id)} />)}</ul>
          {data.pages > 1 && (
            <div className="row" style={{ marginTop: 18, alignItems: "center" }}>
              <button type="button" className="pill s" disabled={data.page <= 1} onClick={() => setPage(data.page - 1)}>Previous</button>
              <button type="button" className="pill s" disabled={data.page >= data.pages} onClick={() => setPage(data.page + 1)}>Next</button>
              <span className="small">Page {count(data.page)} of {count(data.pages)}</span>
            </div>
          )}
        </>
      )}
    </>
  );
}
