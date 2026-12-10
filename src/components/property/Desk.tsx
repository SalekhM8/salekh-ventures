"use client";

/* The Desk tab: the approved mock-up (demo/desk_mockup.html). Only the owner's own desk has it.

   On the left the houses for sale that are worth a person's time, with how many of each one's checks are done; on the
   right the chosen house with its evidence beside its figures: the profit at the price by the works it needs (or the
   ceiling, for a lot at auction), what it should sell for done up with the street's own sales from the Land Registry,
   what the photos show, what has and has not been checked, and what to watch for.

   What the person does here is saved: the works they say it needs (the figures are then read at that level), a note,
   and "worth a viewing" or "not a deal". A house worth a viewing is on the shortlist and in the Pipeline.

   Quick checks: on each house rated 3 (and each 2 that a quick look could lift) the few things to check on the listing
   or the legal pack in a minute, as tap answers, saved with the house. The questions are the list maker's own
   (strategy/property/code/leads/quick_checks.py, questions()); the works it needs is the grade above, or "already done up".

   Every figure is the list's own. Nothing is worked out here but which of the list's levels is being read. */

import { useCallback, useEffect, useState } from "react";
import { api, cap, count, gbp, Head, Seg, when as timeOf, why, type CheckAnswers, type DeskHouse, type DeskList, type Detail, type Grade, type Lead, type Level, type ProfitLevel } from "./common";
import { Notes } from "./LeadSheet";

type Filter = "all" | "sale" | "auc" | "short" | "passed" | "unread" | "checks";
const CHIPS = [["all", "To vet"], ["unread", "Needs your eyes"], ["sale", "For sale"], ["auc", "Auction"], ["short", "Shortlist"]] as const;
const GRADES = [["light", "Light"], ["full", "Full"], ["heavy", "Heavy"]] as const;
const AT: Record<Grade, number> = { light: 0, full: 1, heavy: 2 };
/** Rows of the list to a page: few enough that the sheet is never far below them on a phone. */
const PER = 25;

const money = (n: number) => (n < 0 ? `−${gbp(-n)}` : gbp(n));
const hundreds = (n: number) => gbp(Math.round(n / 100) * 100);
const month = (d: string) => new Date(`${d}-01T12:00:00Z`).toLocaleDateString("en-GB", { month: "short", year: "numeric" });
const isAuction = (x: Lead) => x.price_kind === "auction guide";
/** The day a lot sells, as a number to sort by; a house with no auction day sorts after those that have one. */
const auctionDay = (x: Lead) => { const t = Date.parse(/(\d{1,2} [A-Z][a-z]+ \d{4})/.exec((x.why ?? []).find((w) => w.startsWith("Auction: ")) ?? "")?.[1] ?? ""); return Number.isNaN(t) ? Number.MAX_SAFE_INTEGER : t; };
const lineOf = (x: Lead, start: string) => (x.why ?? []).find((w) => w.startsWith(start)) ?? null;
const bestSale = (x: Lead) => ((x.street_sales ?? []).length > 0 ? Math.max(...(x.street_sales ?? []).map((s) => s.p)) : null);
/** Our done-up figure sits a quarter or more above anything its own street has sold for. */
export const aboveStreet = (x: Lead) => { const b = bestSale(x); return typeof x.done_up_value === "number" && b !== null && x.done_up_value >= 1.25 * b; };
const lower = (label: string) => (label === "Full refurbishment" ? "a full refurbishment" : label.toLowerCase());

/** What the photo read left open: a different type or size from the records, a lease with no years given, how it is built. */
function openQuestions(x: Lead): string[] {
  const out = (x.cautions ?? []).filter((c) => c.startsWith("Open question: ")).map((c) => c.slice("Open question: ".length));
  const held = /Held at \d: (.+?)$/.exec(x.profit_basis)?.[1];
  return out.length === 0 && held ? [held] : out;
}
/** The same in a few words, for a row of the list. */
const shortly = (q: string) => (/type of house/.test(q) ? "a different type of house from the records" : /floor area/.test(q) ? "a different size from the records" : /leasehold/.test(q) ? "the lease length is not given" : /how the house is built/.test(q) ? "how it is built is not known" : q.split(/[;,]/)[0]);

/** Which level of works the figures are read at: the person's own grade if they gave one, else what the photos show. */
function levelOf(h: DeskHouse): { label: string | null; mine: boolean } {
  const levels = h.lead.most_to_pay_levels ?? [];
  if (h.grade && levels[AT[h.grade]]) return { label: levels[AT[h.grade]].label, mine: true };
  return { label: h.lead.seen_level ?? null, mine: false };
}
/** The profit at that level; with no level known, at the middle one (a full refurbishment). */
function profitAt(h: DeskHouse): ProfitLevel | null {
  const rows = h.lead.profit_levels ?? [];
  const { label } = levelOf(h);
  return rows.find((p) => p.label === label) ?? rows[1] ?? rows[0] ?? null;
}
/** The most to bid: at the person's grade, else the list's own figure for what the photos show. null: nobody has said which level. */
function ceilingOf(h: DeskHouse): number | null {
  const levels = h.lead.most_to_pay_levels ?? [];
  if (h.grade && levels[AT[h.grade]]) return levels[AT[h.grade]].max_price;
  if (typeof h.lead.most_to_pay === "number") return h.lead.most_to_pay;
  return levels.find((l) => l.label === h.lead.seen_level)?.max_price ?? null;
}
const ends = (levels: Level[]) => ({ low: Math.min(...levels.map((l) => l.max_price)), high: Math.max(...levels.map((l) => l.max_price)) });

/* ---- Quick checks ---- */
type Choices = readonly (readonly [string, string])[];
interface Question { k: keyof CheckAnswers; t: string; o?: Choices; multi?: boolean; input?: "text" | "number"; hint?: string }
const STATUS: Choices = [["yes", "Yes"], ["under_offer", "Sold STC or under offer"], ["gone", "Gone or withdrawn"]];
const FLAGS: Choices = [["tenant", "Tenant in place"], ["cracks", "Cracks or subsidence"], ["non_standard", "Non-standard build"], ["flat_roof", "Flat roof"], ["none", "None"]];
/** A 2 for profit that a quick look could lift: its reason says one of these. The same words as the runner's. */
const LIFTABLE = /no house number|different size|no energy certificate/;
const answersOf = (h: DeskHouse): CheckAnswers => h.checks?.answers ?? {};
const doneUp = (h: DeskHouse) => answersOf(h).works === "done_up";
const today = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** The quick checks a house has, or null when it has none: for sale, rated 3 or more (or a 2 a quick look could lift), and not an auction already past. */
function questionsOf(h: DeskHouse): Question[] | null {
  const x = h.lead;
  if (x.market !== "on" || x.profit_rating < 2 || (x.profit_rating === 2 && !LIFTABLE.test(x.profit_basis))) return null;
  const day = auctionDay(x);
  if (day !== Number.MAX_SAFE_INTEGER && day < today()) return null;
  const text = [...(x.cautions ?? []), x.profit_basis].join(" ");
  const q: Question[] = [{ k: "status", t: "Still available?", o: STATUS }];
  // Nobody has read the photos: the works it needs (the grade above, or already done up) and what is on the page.
  if ((x.seen ?? []).length === 0) {
    q.push({ k: "works", t: "From the photos, how much work?" });
    q.push({ k: "flags", t: "Any of these on the page or the photos?", o: FLAGS, multi: true });
  }
  if (/no house number/i.test(text)) q.push({ k: "number", t: "House number (from the listing, photos or floorplan)", input: "text" });
  if (/different (floor area|size)|agent's size|agent's own figure|no energy certificate/.test(text)) q.push({ k: "m2", t: "Floor area on the floorplan, house only (m²)", input: "number", hint: x.fa ? `We use ${Math.round(x.fa)} m²` : undefined });
  if (/leasehold/i.test(text) && /years/i.test(text)) q.push({ k: "lease", t: "Years left on the lease", input: "number" });
  if (text.includes("both freehold and leasehold")) q.push({ k: "tenure", t: "Freehold or leasehold?", o: [["freehold", "Freehold"], ["leasehold", "Leasehold"]] });
  if (/how the house is built|non-standard/.test(text)) q.push({ k: "build", t: "How is it built?", o: [["brick", "Brick"], ["non_standard", "Non-standard"], ["cant_tell", "Can't tell"]] });
  if (/structural|subsidence|underpin/.test(text)) q.push({ k: "structural", t: "Engineer report or quote seen?", o: [["not_yet", "Not yet"], ["minor", "Yes: minor"], ["serious", "Yes: serious"]] });
  if (isAuction(x)) q.push({ k: "premium", t: "Legal pack: extra buyer's fees beyond what we show (£, 0 if none)", input: "number" });
  return q;
}
const isAnswered = (h: DeskHouse, q: Question) => {
  if (q.k === "works") return h.grade !== null || doneUp(h);
  const v = answersOf(h)[q.k];
  return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== "";
};
/** How many of a house's quick checks are answered, of how many. null: it has none. */
function quickTally(h: DeskHouse): { done: number; of: number } | null {
  const q = questionsOf(h);
  return q ? { done: q.filter((x) => isAnswered(h, x)).length, of: q.length } : null;
}
const quickOpen = (h: DeskHouse) => { const t = quickTally(h); return t !== null && t.done < t.of; };
/** The order of the list maker's own page: auction lots rated 3, then houses for sale rated 3, then the 2s; soonest auction, then the list's order. */
const quickGroup = (h: DeskHouse) => (h.lead.profit_rating >= 3 && isAuction(h.lead) ? 0 : h.lead.profit_rating >= 3 ? 1 : 2);

type Check = [done: boolean, what: string, detail: string];
function checksOf(h: DeskHouse): Check[] {
  const x = h.lead;
  const text = (x.cautions ?? []).join(" ").toLowerCase();
  const seen = (x.seen ?? []).length > 0;
  const sales = x.street_sales ?? [];
  const street = x.street ?? "its street";
  const out: Check[] = [];
  out.push([seen || h.grade !== null || doneUp(h), "Photos of the inside seen", seen ? (x.seen_note ?? "Read from the listing") : h.grade ? `You looked and graded it: ${lower((x.most_to_pay_levels ?? [])[AT[h.grade]]?.label ?? h.grade)}` : doneUp(h) ? "You looked: already done up" : "Not seen yet"]);
  const unsure = !x.num || /confirm it with the agent|best reading/.test(text);
  const number = answersOf(h).number;
  out.push(number ? [true, "House number confirmed", `You read it: ${/^\d/.test(number) ? `No. ${number}` : number}`] : [!unsure, "House number confirmed", !x.num ? "No house number on the listing" : unsure ? "The page does not show the number" : "Matches the records"]);
  const best = bestSale(x);
  out.push([typeof x.done_up_value === "number" && sales.length >= 2 && !aboveStreet(x), "Its own street backs the value", best !== null ? `${sales.length} ${sales.length === 1 ? "sale" : "sales"} of this type on ${street} since 2022, the best at ${gbp(best)}` : `No sale of this type on ${street} since 2022`]);
  const a = answersOf(h);
  if (isAuction(x)) out.push(typeof a.premium === "number" ? [true, "Legal pack read", a.premium === 0 ? "You read it: no extra buyer's fees" : `You read it: ${gbp(a.premium)} more in buyer's fees`] : [false, "Legal pack read", "Not read yet"]);
  const status = STATUS.find(([k]) => k === a.status)?.[1];
  out.push(status ? [a.status === "yes", "Still for sale", `You checked: ${status.charAt(0).toLowerCase()}${status.slice(1)}`] : [Boolean(x.seen_note), "Still for sale", x.seen_note ? "On the page when it was read" : "Not checked"]);
  // A question the page left open (a different type or size from the records, a lease with no years, how it is built) is a check not done.
  const open = openQuestions(x);
  if (open.length > 0) out.push([false, "No open question on the page", open.map((q) => cap(shortly(q))).join(". ")]);
  return out;
}

function headline(h: DeskHouse): string {
  const x = h.lead;
  const levels = x.most_to_pay_levels ?? [];
  if (typeof x.done_up_value !== "number" || levels.length === 0) return "No figure we stand behind";
  // A question the photo read left open comes before any figure.
  const open = openQuestions(x);
  if (open.length > 0) return `Check first: ${shortly(open[0])}`;
  if (doneUp(h)) return "You saw it already done up";
  if (isAuction(x)) { const c = levelOf(h).label === null ? null : ceilingOf(h); return c !== null ? `Bid up to ${gbp(c)}` : `Not seen: ceiling ${gbp(ends(levels).low)} to ${gbp(ends(levels).high)}`; }
  const p = profitAt(h);
  if (!p) return `Most to pay ${gbp(ends(levels).low)} to ${gbp(ends(levels).high)}`;
  // Nobody has looked inside: no profit is claimed until the works are known.
  if (levelOf(h).label === null) return "Not seen: open it and grade the works";
  return `${p.profit >= 0 ? "Makes" : "Loses"} about ${gbp(Math.abs(p.profit))}`;
}

/** Said after a figure whose done-up value has fewer than two sales of its type on its own street behind it. */
const unbacked = (x: Lead) => ((x.street_sales ?? []).length >= 2 && !aboveStreet(x) ? "" : " The done-up figure behind this is not backed by its own street's sales: see the checks.");

function claimOf(h: DeskHouse): string {
  const x = h.lead;
  const levels = x.most_to_pay_levels ?? [];
  const price = typeof x.price === "number" ? gbp(x.price) : "";
  if (typeof x.done_up_value !== "number" || levels.length === 0) return `${isAuction(x) ? "Guide" : "Asking"} ${price}. We do not stand behind a profit figure here: see why below.`;
  if (doneUp(h)) return `${isAuction(x) ? "Guide" : "Asking"} ${price}. You saw it already done up, so no level of works applies and no profit is claimed.`;
  const open = openQuestions(x);
  const first = open.length > 0 ? ` Check first: ${open[0]}` : "";
  if (isAuction(x)) {
    const c = levelOf(h).label === null ? null : ceilingOf(h);
    if (c !== null && first) return `Guide ${price}, which is only where bidding starts. On the records your ceiling is ${gbp(c)}.${first}`;
    return c !== null ? `Guide ${price}, which is only where bidding starts. Your ceiling is ${gbp(c)}: at that price the numbers leave your 20%.${unbacked(x)}`
      : `Guide ${price}, which is only where bidding starts. Nobody has looked inside yet: your ceiling runs from ${gbp(ends(levels).low)} with heavy works to ${gbp(ends(levels).high)} with light. Look, then choose the works below.`;
  }
  const p = profitAt(h);
  if (!p) return `Asking ${price}. The most to pay runs from ${gbp(ends(levels).low)} to ${gbp(ends(levels).high)} by the works it needs.`;
  if (levelOf(h).label === null) return `Asking ${price}. Nobody has looked inside yet, so no profit is claimed. Open the listing, look, and choose the works below: the table shows what each level would leave if our done-up figure holds.`;
  if (first) return `Asking ${price}. On the records it would ${p.profit >= 0 ? "make" : "lose"} about ${gbp(Math.abs(p.profit))} with ${lower(p.label)}.${first}`;
  return `Asking ${price}. After every cost you would ${p.profit >= 0 ? "make" : "lose"} about ${gbp(Math.abs(p.profit))} with ${lower(p.label)}.${unbacked(x)}`;
}

function Ticks({ rows }: { rows: Check[] }) {
  return <ul className="ticks">{rows.map(([done, what, detail]) => <li key={what}><b className={done ? undefined : "no"}>{done ? "✓" : "—"}</b><span>{what}<div className="small">{detail}</div></span></li>)}</ul>;
}

/**
 * Tap answers that may be several at once, or that wrap on a narrow screen: the segmented control's own track and chips,
 * each chosen one drawn as its thumb is. `multi`: several may be chosen; otherwise one, and tapping it again takes it back.
 */
function Picks({ items, value, onChange, label, disabled }: { items: Choices; value: string[]; onChange: (id: string) => void; label: string; disabled?: boolean }) {
  return (
    <div className="chips seg many" role="group" aria-label={label}>
      {items.map(([id, text]) => <button key={id} type="button" className="chip" aria-pressed={value.includes(id)} disabled={disabled} onClick={() => onChange(id)}>{text}</button>)}
    </div>
  );
}

/** The quick checks on the chosen house, with the desk's own figures at each level of works beside them. */
function QuickChecks({ h, questions, busy, save }: { h: DeskHouse; questions: Question[]; busy: boolean; save: (body: Record<string, unknown>) => Promise<boolean> }) {
  const x = h.lead;
  const a = answersOf(h);
  const typed = questions.filter((q) => q.input);
  const shownTyped = () => Object.fromEntries(typed.map((q) => [q.k, a[q.k] === undefined ? "" : String(a[q.k])]));
  const [draft, setDraft] = useState<Record<string, string>>(shownTyped);
  const [seenAt, setSeenAt] = useState(h.checks?.at ?? null);
  if (seenAt !== (h.checks?.at ?? null)) { setSeenAt(h.checks?.at ?? null); setDraft(shownTyped()); }
  const dirty = typed.some((q) => (draft[q.k] ?? "").trim() !== (a[q.k] === undefined ? "" : String(a[q.k])));
  const saveTyped = () => {
    const body: Record<string, unknown> = {};
    for (const q of typed) {
      const v = (draft[q.k] ?? "").trim().replace(/^£/, "").replace(/,/g, "");
      if (v === (a[q.k] === undefined ? "" : String(a[q.k]))) continue;
      // A figure that is not a number is sent as written, so the runner refuses it (and says so) rather than taking the answer back.
      body[q.k] = v === "" ? null : q.input === "number" && Number.isFinite(Number(v)) ? Number(v) : v;
    }
    return save(body);
  };
  const pick = (q: Question, id: string) => {
    if (q.multi) {
      const now = (a[q.k] as string[] | undefined) ?? [];
      const next = now.includes(id) ? now.filter((f) => f !== id) : id === "none" ? ["none"] : [...now.filter((f) => f !== "none"), id];
      return save({ [q.k]: next.length > 0 ? next : null });
    }
    return save({ [q.k]: a[q.k] === id ? null : id });
  };
  const profits = x.profit_levels ?? [];
  const levels = x.most_to_pay_levels ?? [];
  const shown = levelOf(h);
  const rows = (levels.length > 0 ? levels : profits).map((l) => ({ label: l.label, works: l.works, profit: profits.find((p) => p.label === l.label)?.profit ?? null, most: levels.find((m) => m.label === l.label)?.max_price ?? null }));
  const tally = quickTally(h);
  return (
    <div className="grid2">
      <div>
        <h3>Quick checks</h3>
        <p className="small" style={{ marginTop: 6 }}>A minute on the listing{isAuction(x) ? " or the legal pack" : ""}. Each answer is saved as you tap.{questions.some((q) => q.k === "works") ? " The works it needs are chosen above." : ""} Anything else goes in your notes below.</p>
        {questions.filter((q) => q.o).map((q) => (
          <div key={q.k} style={{ marginTop: 14 }}>
            <p style={{ marginBottom: 8 }}>{q.t}</p>
            <Picks items={q.o ?? []} value={q.multi ? ((a[q.k] as string[] | undefined) ?? []) : typeof a[q.k] === "string" ? [a[q.k] as string] : []} onChange={(id) => void pick(q, id)} label={q.t} disabled={busy} />
          </div>
        ))}
        {typed.length > 0 && (
          <>
            <div className="fields-grid" style={{ marginTop: 16 }}>
              {typed.map((q) => (
                <label key={q.k}>{q.t}
                  <input type="text" inputMode={q.input === "number" ? "numeric" : "text"} value={draft[q.k] ?? ""} onChange={(e) => setDraft({ ...draft, [q.k]: e.target.value.slice(0, 20) })} />
                  {q.hint && <span className="small">{q.hint}</span>}
                </label>
              ))}
            </div>
            <div className="actions" style={{ marginTop: 10 }}>
              <button type="button" className="btn" disabled={busy || !dirty} onClick={() => void saveTyped()}>Save</button>
              <span className="small">{dirty ? "Not saved yet." : ""}</span>
            </div>
          </>
        )}
        <p className="small" style={{ marginTop: 12 }}>{tally ? `${tally.done} of ${tally.of} answered.` : ""}{h.checks ? ` Saved at ${timeOf(h.checks.at)}.` : ""}</p>
      </div>
      {rows.length > 0 && (
        <div className="inset">
          <h3>What your answer means</h3>
          <table><tbody>{rows.map((r) => (
            <tr key={r.label} className={r.label === shown.label ? (shown.mine ? "hit mine" : "hit") : undefined}>
              <td>{r.label}<div className="small">{hundreds(r.works)} of works</div></td>
              <td style={{ whiteSpace: "normal" }}>{r.profit !== null && <span style={{ whiteSpace: "nowrap" }}>{money(r.profit)}</span>}<div className={r.profit !== null ? "small" : undefined}>{r.most !== null ? `${isAuction(x) ? "bid" : "pay"} up to ${gbp(r.most)}` : ""}</div></td>
            </tr>))}</tbody></table>
          <p className="small" style={{ marginTop: 10 }}>{doneUp(h) ? "You saw it already done up: none of these levels applies." : `The desk's own figures: the profit at ${gbp(x.price ?? 0)} and the most to ${isAuction(x) ? "bid" : "pay"}, at each level of works${x.fa ? `, on ${Math.round(x.fa)} m²` : ""}. A different answer is re-rated with the list.`}</p>
        </div>
      )}
    </div>
  );
}

/** The chosen house. `reload`: something about it was saved, so the list is read again. */
function DeskSheet({ h, reload, openFull }: { h: DeskHouse; reload: () => Promise<void>; openFull: (id: string) => void }) {
  const x = h.lead;
  const [detail, setDetail] = useState<Detail | null>(null);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const [passing, setPassing] = useState(false);
  const [reason, setReason] = useState("");
  const fetchDetail = useCallback(() => api<Detail>("GET", `houses/${h.id}`), [h.id]);
  useEffect(() => {
    let live = true;
    void fetchDetail().then((r) => { if (live && r.ok) setDetail(r.body); });
    return () => { live = false; };
  }, [fetchDetail]);

  const act = async (path: string, body: unknown, fail?: string) => {
    setBusy(true); setSaid("");
    const r = await api("POST", `houses/${h.id}/${path}`, body);
    setBusy(false);
    if (!r.ok) setSaid(fail && r.status === 422 ? fail : why(r.body.reason ?? "x"));
    await reload();
    return r.ok;
  };
  const grade = (level: Grade | "none") => act("grade", { level });
  const answer = (body: Record<string, unknown>) => act("checks", body, "That answer could not be saved: check the figure.");
  const questions = questionsOf(h);

  const auction = isAuction(x);
  const levels = x.most_to_pay_levels ?? [];
  const profits = x.profit_levels ?? [];
  const shown = levelOf(h);
  const p = profitAt(h);
  const valued = typeof x.done_up_value === "number" && levels.length > 0;
  const sales = x.street_sales ?? [];
  const street = x.street ?? "its street";
  const seen = x.seen ?? [];
  const checks = checksOf(h);
  const mark = shown.mine ? "hit mine" : "hit";
  const when = lineOf(x, "Auction: "), viewing = lineOf(x, "Viewing: "), fees = lineOf(x, "Buyer's fees: ");
  const url = h.listingUrl;

  return (
    <article className="glass sheet" id="card" aria-live="polite">
      <div className="sheethead">
        <div style={{ minWidth: 0 }}>
          <h2>{h.address}, {h.postcode}</h2>
          <p className="small" style={{ marginTop: 6 }}>{[cap(x.type), x.fa ? `${Math.round(x.fa)} m²` : null].filter(Boolean).join(" · ")}</p>
          {url && <p style={{ marginTop: 12 }}><a className="btn primary" style={{ display: "inline-block", textDecoration: "none" }} href={url} target="_blank" rel="noreferrer">{/google\.[a-z.]+\/search/.test(url) ? "Find the listing" : "Open the listing"}</a></p>}
        </div>
        <div className="actions">
          <span className={`pill ${auction ? "w" : "g"}`}>{auction ? "Auction" : "For sale"}</span>
          {when && <span className="pill q">{when.replace("Auction: ", "").split(",")[0]}</span>}
          {h.decision === "interested" && <span className="pill w">On your shortlist</span>}
          {h.decision === "pass" && <span className="pill b">Not a deal</span>}
        </div>
      </div>
      <p className="claim">{claimOf(h)}</p>

      <div className="grid2" style={{ gap: 16 }}>
        {!valued ? <div className="inset"><h3>No figure</h3><p style={{ marginTop: 10 }}>{x.profit_basis}</p></div>
          : !auction && profits.length > 0 && p ? (
            <div className="inset">
              <h3>Profit at {gbp(x.price ?? 0)}</h3>
              <table><tbody>{profits.map((q) => (
                <tr key={q.label} className={q.label === shown.label ? mark : undefined}>
                  <td>{q.label}<div className="small">{hundreds(q.works)} of works</div></td>
                  <td style={{ whiteSpace: "normal" }}><span style={{ whiteSpace: "nowrap" }}>{money(q.profit)}</span><div className="small">{Math.round(q.ret * 100)}% on what you spend</div></td>
                </tr>))}</tbody></table>
              <p className="small" style={{ marginTop: 10 }}>If our done-up figure is 15% out either way, {lower(p.label)} gives {money(p.low)} to {money(p.high)}. Counted: stamp duty {gbp(p.stamp_duty)}, legal {gbp(p.legal)}, selling {gbp(p.selling)}{p.fees > 0 ? `, buyer's fees ${gbp(p.fees)}` : ""}, and the works.</p>
            </div>
          ) : (
            <div className="inset">
              <h3>{auction ? "Your ceiling, by the works it needs" : "Most to pay, by the works it needs"}</h3>
              <table><tbody>{levels.map((q) => (
                <tr key={q.label} className={q.label === shown.label ? mark : undefined}>
                  <td>{q.label}<div className="small">{hundreds(q.works)} of works</div></td>
                  <td>{gbp(q.max_price)}</td>
                </tr>))}</tbody></table>
              <p className="small" style={{ marginTop: 10 }}>{x.profit_basis}</p>
            </div>
          )}
        <div className="inset">
          <div className="sheethead" style={{ alignItems: "center" }}><h3>Done up, it should sell for</h3>{aboveStreet(x) && <span className="pill b">Above its street</span>}</div>
          <span className="big">{typeof x.done_up_value === "number" ? gbp(x.done_up_value) : "Not shown"}</span>
          <p className="small" style={{ marginTop: 8 }}>{typeof x.done_up_value === "number" ? "Our figure. On houses sold after improvement it landed within 15% of the sale price about two times in three." : "We do not stand behind a figure for this house, so none is shown."}</p>
          <h3 style={{ marginTop: 16 }}>Sold on {street}, same type</h3>
          {sales.length > 0 ? (
            <>
              <table><tbody>{sales.map((s, i) => <tr key={`${s.n}-${s.d}-${i}`}><td>{/^\d/.test(s.n) ? `No. ${s.n}` : s.n}<div className="small">{month(s.d)}</div></td><td>{gbp(s.p)}</td></tr>)}</tbody></table>
              <p className="small" style={{ marginTop: 8 }}>Land Registry, open-market sales since 2022.</p>
            </>
          ) : <p style={{ marginTop: 8 }}>None since 2022. The figure above comes from the wider area: treat it with care.</p>}
        </div>
      </div>

      <div className="grid2">
        <div>
          {seen.length > 0 ? (
            <>
              <h3>What the photos show</h3>
              <ul className="reasons">{seen.map((t, i) => <li key={`${i}-${t}`}>{cap(t)}</li>)}</ul>
              {x.seen_note && <p className="small" style={{ marginTop: 10 }}>{x.seen_note}</p>}
              <h3 style={{ marginTop: 18 }}>The works, as you see them</h3>
            </>
          ) : (
            <>
              <h3>The works</h3>
              <p style={{ marginTop: 10 }}>We could not open this listing&apos;s photos. Open it, look, and choose:</p>
            </>
          )}
          <div className="actions" style={{ marginTop: 10 }}>
            <Seg items={GRADES} value={h.grade} onChange={(g) => void grade(g)} label="The works it needs" disabled={busy || levels.length === 0} watch={h.id} />
            {seen.length === 0 && !doneUp(h) && <button type="button" className="linkbtn" disabled={busy} onClick={() => void answer({ works: "done_up" })}>Already done up</button>}
            {(h.grade || doneUp(h)) && <button type="button" className="linkbtn" disabled={busy} onClick={() => void (doneUp(h) ? answer({ works: null }) : grade("none"))}>Clear</button>}
          </div>
          <p className="small" style={{ marginTop: 8 }}>{h.grade ? "The figures on this page are read at your grade." : doneUp(h) ? "You saw it already done up: no level of works applies, so no profit is claimed." : seen.length > 0 ? "Choose one if you see it differently: the figures are then read at your grade." : "Until you choose, no profit is claimed: the table shows every level."}</p>
        </div>
        <div><h3>Checked</h3><Ticks rows={checks} /></div>
      </div>

      {questions && <QuickChecks h={h} questions={questions} busy={busy} save={answer} />}

      {(when || viewing || fees) && (
        <div>
          <h3>The auction</h3>
          <table><tbody>{[when, viewing, fees].filter((t): t is string => t !== null).map((t) => <tr key={t}><td>{t.split(": ")[0]}</td><td style={{ whiteSpace: "normal", textAlign: "right" }}>{t.slice(t.indexOf(": ") + 2)}</td></tr>)}</tbody></table>
        </div>
      )}
      {(x.cautions ?? []).length > 0 && <div><h3>Watch for</h3><ul className="reasons">{(x.cautions ?? []).map((t, i) => <li key={`${i}-${t}`}>{cap(t)}</li>)}</ul></div>}

      {detail && <Notes id={h.id} saved={detail.note ?? null} onSaved={async () => { const r = await fetchDetail(); if (r.ok) setDetail(r.body); await reload(); }} />}

      {passing ? (
        <div className="stack">
          <label>Why is it not a deal? A few words: it is kept with the house.
            <textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value.slice(0, 1000))} />
          </label>
          <div className="actions">
            <button type="button" className="btn primary" disabled={busy || !reason.trim()} onClick={async () => { if (await act("decision", { decision: "pass", reason }, "Say why in a few words.")) { setPassing(false); setReason(""); } }}>Not a deal</button>
            <button type="button" className="btn" onClick={() => { setPassing(false); setSaid(""); }}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="actions">
          <button type="button" className="btn primary" disabled={busy || h.decision === "interested"} onClick={() => void act("decision", { decision: "interested" })}>Worth a viewing</button>
          <button type="button" className="btn" disabled={busy || h.decision === "pass"} onClick={() => setPassing(true)}>Not a deal</button>
          {seen.length > 0 && valued && <a className="btn" style={{ textDecoration: "none" }} href={`/house/property/deal?house=${h.id}`} target="_blank" rel="noreferrer">Deal sheet</a>}
          <button type="button" className="linkbtn" onClick={() => openFull(h.id)}>Viewings and emails for this house</button>
        </div>
      )}
      {said && <p role="alert"><b>{said}</b></p>}
      {h.decision === "pass" && h.passReason && <p className="small">Not a deal: {h.passReason}</p>}
    </article>
  );
}

/**
 * `active`: whether this tab is the one on screen (its list is kept while another is). `turn`: goes up when something
 * elsewhere changed what it shows. `changed`: something was saved here. `openFull`: the same house on its full sheet,
 * where a viewing is recorded and an email to the agent is drafted. `loaded`: when the list was loaded, for the one sentence.
 * `initial`: a house to open straight away (from ?tab=desk&house= in the address).
 */
export function Desk({ active, turn, changed, openFull, loaded, initial = null }: { active: boolean; turn: number; changed: () => void; openFull: (id: string) => void; loaded: string | null; initial?: string | null }) {
  const [list, setList] = useState<DeskList | null>(null);
  const [problem, setProblem] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [chosen, setChosen] = useState<string | null>(initial);
  const [page, setPage] = useState(1);
  // A house that was linked to is shown wherever it now stands: on the shortlist, among those passed on, or still to vet.
  const [placed, setPlaced] = useState(initial === null);
  const fetchList = useCallback(() => api<DeskList>("GET", "desk"), []);
  const apply = useCallback((r: Awaited<ReturnType<typeof fetchList>>) => {
    if (r.ok) { setList(r.body); setProblem(""); } else setProblem(r.status === 401 ? "You are signed out. Sign in again." : "Your desk could not be loaded just now. Try again in a moment.");
  }, []);
  useEffect(() => {
    let live = true;
    void fetchList().then((r) => { if (live) apply(r); });
    return () => { live = false; };
    // `turn` goes up when something was saved, here or on another tab.
  }, [apply, fetchList, turn]);
  const reload = useCallback(async () => { apply(await fetchList()); changed(); }, [apply, fetchList, changed]);

  // A 2 for profit is on the list only for its quick checks: it joins the rest once graded or decided, as any house does.
  // An auction lot put back after it did not sell is on the Unsold tab, not here.
  const everything = (list?.houses ?? []).filter((h) => !h.lead.unsold);
  const all = everything.filter((h) => h.lead.profit_rating >= 3 || h.grade !== null || h.decision !== null);
  if (list && !placed) {
    setPlaced(true);
    const linked = all.find((h) => h.id === initial);
    if (linked?.decision) setFilter(linked.decision === "interested" ? "short" : "passed");
    else if (linked && (linked.lead.seen ?? []).length === 0 && !doneUp(linked)) setFilter("unread");
    else if (!linked && everything.some((h) => h.id === initial)) setFilter("checks");
  }
  const read = (h: DeskHouse) => (h.lead.seen ?? []).length > 0;
  // Nothing open against it first, then the better rated, then the soonest auction, then the list's own order.
  const clear = (h: DeskHouse) => openQuestions(h.lead).length === 0;
  const ordered = [...all].sort((a, b) => Number(clear(b)) - Number(clear(a)) || b.lead.profit_rating - a.lead.profit_rating || auctionDay(a.lead) - auctionDay(b.lead) || a.lead.rank - b.lead.rank);
  // A house is finished once someone has seen inside: our reader, or the owner (who then says what works it needs).
  // One nobody has seen waits under "Needs your eyes": the listing is opened, looked at and graded, and it joins the rest.
  const seenInside = (h: DeskHouse) => read(h) || h.grade !== null || doneUp(h);
  const undecided = ordered.filter((h) => h.decision === null && seenInside(h));
  const waiting = ordered.filter((h) => h.decision === null && !seenInside(h));
  // Quick checks: every undecided house that has them, those with checks still open first, in the list maker's own order.
  const checking = everything.filter((h) => h.decision === null && questionsOf(h) !== null)
    .sort((a, b) => Number(quickOpen(b)) - Number(quickOpen(a)) || quickGroup(a) - quickGroup(b) || auctionDay(a.lead) - auctionDay(b.lead) || a.lead.rank - b.lead.rank);
  const checksOpen = checking.filter(quickOpen).length;
  const rows = filter === "short" ? ordered.filter((h) => h.decision === "interested") : filter === "passed" ? ordered.filter((h) => h.decision === "pass")
    : filter === "unread" ? waiting : filter === "checks" ? checking : undecided.filter((h) => filter === "all" || isAuction(h.lead) === (filter === "auc"));
  const passed = all.filter((h) => h.decision === "pass").length;
  const short = all.filter((h) => h.decision === "interested").length;

  // The house in the panel is always one of the rows: when it leaves them (decided, or the filter changed), the first row takes its place.
  const pages = Math.max(1, Math.ceil(rows.length / PER));
  const at = Math.min(page, pages);
  const shownRows = rows.slice((at - 1) * PER, at * PER);
  const current = rows.find((h) => h.id === chosen) ?? shownRows[0] ?? null;

  const choose = (id: string) => {
    setChosen(id);
    // The address says which house is open, so that it can be linked to.
    window.history.replaceState(null, "", `/house/property?tab=desk&house=${id}`);
    if (window.matchMedia("(max-width:900px)").matches) requestAnimationFrame(() => document.getElementById("card")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };
  const clean = undecided.filter(clear).length;
  const lede = problem ? problem : !list ? "Loading your desk…"
    : all.length === 0 ? "Nothing is on your desk yet."
    : `${count(undecided.length)} ${undecided.length === 1 ? "house" : "houses"} seen inside${loaded ? `, from the list loaded on ${loaded}` : ""}: ${count(clean)} with nothing open against ${clean === 1 ? "it" : "them"}, ${count(undecided.length - clean)} to check first. ${count(short)} ${short === 1 ? "is" : "are"} on your shortlist.${waiting.length > 0 ? ` ${count(waiting.length)} more need your eyes: we could not see inside them.` : ""}${checksOpen > 0 ? ` ${count(checksOpen)} ${checksOpen === 1 ? "has" : "have"} quick checks open.` : ""}`;
  const tally = !list ? "" : filter === "short" ? `${count(rows.length)} on your shortlist: the houses you marked worth a viewing.`
    : filter === "passed" ? `${count(rows.length)} marked not a deal.`
    : filter === "unread" ? `${count(rows.length)} we could not see inside. Open the listing, look, and choose the works: the house then joins your desk with its figures.`
    : filter === "checks" ? `${count(checksOpen)} with quick checks open, ${count(rows.length - checksOpen)} answered: the houses rated 3, and the 2s a quick look could lift. A minute each on the listing or the legal pack.`
    : `${count(rows.length)} to vet. Nothing here is a deal until the checks on the right are done.`;

  if (!active) return null;
  return (
    <>
      <Head title="Desk">{lede}</Head>
      {list && !problem && (
        <section className="two">
          <div className="side">
            <div className="filters">
              <Seg items={CHIPS} value={filter === "passed" || filter === "checks" ? null : filter} onChange={(f) => { setFilter(f); setPage(1); }} label="Which houses" watch={`${active}-${short}-${waiting.length}-${checksOpen}`} />
            </div>
            <div className="glass" style={{ padding: 10 }}>
              <div className="list" role="list">
                {rows.length === 0 ? <p className="small" style={{ padding: 8 }}>{filter === "short" ? "Nothing on your shortlist yet. Mark a house worth a viewing and it comes here." : "No houses here."}</p>
                  : shownRows.map((h) => {
                    const c = checksOf(h);
                    const t = filter === "checks" ? quickTally(h) : null;
                    const x = h.lead;
                    return (
                      <button key={h.id} type="button" className="row" role="listitem" aria-current={current?.id === h.id} onClick={() => choose(h.id)}>
                        <span style={{ minWidth: 0 }}>
                          <span className="addr">{h.address}, {h.postcode}</span>
                          <span className="meta one"><span className={`pill ${isAuction(x) ? "w" : "g"}`}>{isAuction(x) ? "Auction" : "For sale"}</span>{typeof x.price === "number" ? `${isAuction(x) ? "Guide" : "Asking"} ${gbp(x.price)}` : cap(x.type)}</span>
                          <span className="meta">{headline(h)}</span>
                        </span>
                        {t ? <span className="gain"><b>{t.done}/{t.of}</b><i>answered</i></span>
                          : <span className="gain"><b>{c.filter((y) => y[0]).length}/{c.length}</b><i>checked</i></span>}
                      </button>
                    );
                  })}
              </div>
              {tally && <p className="small" style={{ margin: "10px 8px 4px" }}>{tally}{pages > 1 ? ` Showing ${count((at - 1) * PER + 1)} to ${count(Math.min(rows.length, at * PER))}.` : ""}</p>}
              {pages > 1 && (
                <div className="actions" style={{ margin: "8px 8px 6px", gap: 18 }}>
                  <button type="button" className="linkbtn" disabled={at <= 1} onClick={() => setPage(at - 1)}>Previous</button>
                  <button type="button" className="linkbtn" disabled={at >= pages} onClick={() => setPage(at + 1)}>Next</button>
                </div>
              )}
              {list.total > list.shown && <p className="small" style={{ margin: "6px 8px 4px" }}>The best {count(list.shown)} of {count(list.total)} are shown.</p>}
              {/* The houses with quick checks, and those passed on, are opened from here, as the passed ones always were. */}
              {filter !== "checks" && checksOpen > 0 && <p className="small" style={{ margin: "8px 8px 6px" }}>{count(checksOpen)} with quick checks open. <button type="button" className="linkbtn" style={{ fontSize: "inherit" }} onClick={() => { setFilter("checks"); setPage(1); }}>Show them</button></p>}
              {filter === "passed" || filter === "checks" ? <p style={{ margin: "8px 8px 6px" }}><button type="button" className="linkbtn" onClick={() => { setFilter("all"); setPage(1); }}>Back to the houses to vet</button></p>
                : passed > 0 && <p className="small" style={{ margin: "8px 8px 6px" }}>{count(passed)} marked not a deal. <button type="button" className="linkbtn" style={{ fontSize: "inherit" }} onClick={() => { setFilter("passed"); setPage(1); }}>Show them</button></p>}
            </div>
          </div>
          {current ? <DeskSheet key={current.id} h={current} reload={reload} openFull={openFull} />
            : <article className="glass sheet" id="card" aria-live="polite"><p className="small">Choose a house on the left.</p></article>}
        </section>
      )}
    </>
  );
}
