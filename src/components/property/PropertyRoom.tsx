"use client";

/* The Property room: a client's leads (every house in their area, rated) and their short list of houses with a full
   deal sheet; Interested or Pass on each; the drafts of emails and letters with their yes; and a record of the
   viewings booked. Built to the static designs in white-house/design/property, class for class. The leads' own
   screens are in Leads.tsx and LeadSheet.tsx; what the screens share is in common.tsx.

   Everything is read from, and done through, the site's own proxy (/api/house/...), which adds who is signed in on
   the server. Nothing here can send anything by itself: a yes is recorded by the runner, and in dry run that is all. */

import { useCallback, useEffect, useState } from "react";
import { api, cap, count, gbp, Ratings, statusLine, why, WHY, YourDecision, type Decision, type Lead, type LeadCounts, type OpenItem, type Role, type Viewing } from "./common";
import { Leads } from "./Leads";
import { LeadSheet } from "./LeadSheet";

interface Play { name: string; value: number; value_note: string; numbers: { price: number; stamp_duty: number; legal: number; works: number; selling: number; all_in: number; fees?: number }; profit: number; max_price: number; break_even: number; tested: string }
interface Sheet { fa: number | null; type: string; worth_now: number; worth_note: string; plays: Play[]; best: string; checks: string[]; street_sales: [string, string, number][]; sell_rating?: number; profit_rating?: number; why?: string[]; seen?: string[]; seen_note?: string; max_at?: { label: string; per_m2: number; works: number; max_price: number }[] }
/** What a house on the short list and a lead have in common: they are the same thing to the runner. */
interface Place {
  id: string; address: string; postcode: string; market: "on" | "off"; listingUrl: string | null;
  agent: { name: string | null; email: string; source: string } | null; decision: Decision | null; open: OpenItem[];
  /** Absent only from a runner that does not record viewings yet. */
  viewings?: Viewing[];
  /** The lead, when the leads list names this house; and whether its newest complete list still does. */
  lead?: Lead | null;
  onList?: boolean;
}
/** A house on the short list: it has a full sheet, and so a price. */
interface House extends Place { price: number; priceKind: string; sheet: Sheet }
/** Whatever was opened: a house with a sheet, a lead with none, or both. */
interface Opened extends Place { price: number | null; priceKind: string | null; sheet: Sheet | null }
interface Message { id: string; kind: "enquire" | "viewing" | "offer"; status: string; to: { name: string | null; email: string } | null; subject: string; body: string; offerAmount: number | null; problems: string[]; warnings: string[]; payloadHash: string | null; reason: string | null; note: string | null; auto?: boolean; sendsAt?: string | null }
interface Letter { auto?: boolean; sendsAt?: string | null; toTheOwner?: boolean; id: string; status: string; ownerName: string | null; ownerAddress: string | null; titleNumber: string | null; body: string; problems: string[]; notes: string[]; payloadHash: string | null; reason: string | null; note: string | null }
interface Detail { house: Opened; decisions: Decision[]; messages: Message[]; letters: Letter[] }
interface ComingUp { total: number; viewings: { id: string; propertyId: string; at: string; how: string; address: string; postcode: string }[] }
interface Listing { houses: House[]; comingUp?: ComingUp; ratingsNote?: string | null; mode: "dry_run" | "live"; mailbox: { connected: boolean }; post: { connected: boolean } }

const TYPE: Record<string, string> = { T: "Terraced", S: "Semi-detached", D: "Detached" };
/** Enough rows to show the whole text without scrolling, on a narrow screen too. */
const rowsFor = (text: string) => Math.min(40, Math.max(6, text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 34)), 1)));
const meta = (h: House) => [TYPE[h.sheet.type] ?? h.sheet.type, h.sheet.fa ? `${h.sheet.fa} m²` : null, h.market === "on" ? "on the market" : "not on the market"].filter(Boolean).join(" · ");
const KIND: Record<string, string> = { enquire: "Enquiry email", viewing: "Viewing request", offer: "Offer email" };
const STATUS: Record<string, [string, string]> = {
  draft: ["idle", "Draft"], scheduled: ["waiting", "Goes without asking"], waiting_for_you: ["waiting", "Waiting for your yes"], approved: ["waiting", "Approved, not sent yet"], approved_not_sent: ["idle", "Approved, not sent"],
  sending: ["waiting", "Sending"], sent: ["done", "Sent"], failed: ["failed", "Failed to send"], not_sent: ["idle", "Not sent"],
};
/** When something will go without asking, as the client reads a time: "14:30 on 3 December". */
const when = (iso: string) => { const d = new Date(iso); return `${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })} on ${d.toLocaleDateString("en-GB", { day: "numeric", month: "long" })}`; };
/** How a viewing came about, and where it stands. */
const HOW: Record<string, string> = { agent: "Confirmed by the estate agent", open: "An open viewing", owner: "Agreed with the owner" };
const HOW_CHOICES: [Viewing["how"], string][] = [["agent", "The agent confirmed it"], ["open", "An open viewing"], ["owner", "The owner agreed"]];
const VIEWING: Record<string, [string, string]> = { booked: ["waiting", "Booked"], done: ["done", "Done"], cancelled: ["idle", "Cancelled"] };
const BAD_TIME = "Give the date and time. It can be up to 30 days ago or up to 12 months ahead.";
/** When a viewing is, as the client reads it: "Saturday 5 December at 10:30". The year is said when it is not this one. */
const viewingTime = (iso: string) => {
  const d = new Date(iso);
  return `${d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) })} at ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
};
function HouseCard({ h, open }: { h: House; open: () => void }) {
  const play = h.sheet.plays[0];
  const [tone, line] = statusLine(h.open, h.decision?.decision ?? null, h.decision?.reason ?? null);
  return (
    <li className="card">
      <div className="head">
        <div style={{ minWidth: 0 }}>
          <div className="addr">{h.address}, {h.postcode}</div>
          <div className="small" style={{ marginTop: 4 }}>{meta(h)}</div>
        </div>
        <div style={{ textAlign: "right" }}><div className="price">{gbp(h.price)}</div><div className="small">{h.priceKind}</div></div>
      </div>
      {h.sheet.why?.[0] && <p className="why1">{h.sheet.why[0]}</p>}
      <Ratings sell={h.sheet.sell_rating} profit={h.sheet.profit_rating} />
      {play && <p className="small" style={{ marginTop: 10, color: "var(--muted)" }}>Profit {gbp(play.profit)} at this price · most to pay {gbp(play.max_price)}</p>}
      <div className="head" style={{ marginTop: 12, alignItems: "center" }}>
        <span className={`state ${tone}`}>{line}</span>
        <button type="button" className="pill s" onClick={open}>Open</button>
      </div>
    </li>
  );
}

function Numbers({ play, levels }: { play: Play; levels?: Sheet["max_at"] }) {
  const x = play.numbers;
  const rows: [string, string, boolean?][] = [
    ["Purchase", gbp(x.price)], ["Stamp duty", gbp(x.stamp_duty)], ["Legal", gbp(x.legal)], ["Works", gbp(x.works)], ...(typeof x.fees === "number" && x.fees > 0 ? [["Auction reservation fee", gbp(x.fees)] as [string, string, boolean?]] : []), ["Selling costs", gbp(x.selling)], ["All in", gbp(x.all_in), true],
    ["Value after", gbp(play.value)], ["Profit", gbp(play.profit), true], ["Return on total in", `${Math.round((play.profit / x.all_in) * 100)}%`], ["Break-even price", gbp(play.break_even)],
    // The most to pay at each level of works when the list carries them; the level the sheet is worked at is shown in bold.
    ...(Array.isArray(levels) && levels.length
      ? levels.map((l): [string, string, boolean?] => [`Most to pay: ${l.label.toLowerCase()} (£${l.per_m2} per m²)`, gbp(l.max_price), l.max_price === play.max_price])
      : [["Most to pay for your return", gbp(play.max_price)] as [string, string, boolean?]]),
  ];
  return <table><tbody>{rows.map(([k, v, bold]) => <tr key={k} className={bold ? "t" : undefined}><td>{k}</td><td className="r">{v}</td></tr>)}</tbody></table>;
}

/** The draft-and-approve card for one email. */
function MessageCard({ m, role, dryRun, reload }: { m: Message; role: Role; dryRun: boolean; reload: () => Promise<void> }) {
  const [subject, setSubject] = useState(m.subject);
  const [body, setBody] = useState(m.body);
  const [toName, setToName] = useState(m.to?.name ?? "");
  const [toEmail, setToEmail] = useState(m.to?.email ?? "");
  const [offer, setOffer] = useState(m.offerAmount === null ? "" : String(m.offerAmount));
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const [seen, setSeen] = useState(m);
  if (seen !== m) { setSeen(m); setSubject(m.subject); setBody(m.body); setToName(m.to?.name ?? ""); setToEmail(m.to?.email ?? ""); setOffer(m.offerAmount === null ? "" : String(m.offerAmount)); }
  const open = ["draft", "scheduled", "waiting_for_you", "approved", "approved_not_sent"].includes(m.status);
  const amount = offer.trim() === "" ? null : Number(offer.replace(/[£,\s]/g, ""));
  const dirty = subject !== m.subject || body !== m.body || toEmail.trim() !== (m.to?.email ?? "") || toName.trim() !== (m.to?.name ?? "") || (m.kind === "offer" && amount !== m.offerAmount);
  const [tone, label] = STATUS[m.status] ?? ["idle", m.status];
  const run = async (work: () => Promise<{ ok: boolean; status: number; body: { reason?: string; held?: string | null; status?: string; note?: string } }>) => {
    setBusy(true); setSaid("");
    const r = await work();
    setBusy(false);
    setSaid(r.ok ? (r.body.note ?? why(r.body.held ?? (r.body.status === "approved" ? r.body.reason : null))) : why(r.body.reason));
    await reload();
  };
  const save = () => run(() => api("POST", `messages/${m.id}`, {
    subject, body, to: toEmail.trim() ? { name: toName.trim() || undefined, email: toEmail.trim() } : null,
    ...(m.kind === "offer" && amount !== m.offerAmount && role === "client" ? { offerAmount: amount } : {}),
  }));
  const decide = (decision: "send" | "dont_send") => run(() => api("POST", `messages/${m.id}/decision`, { decision, ...(decision === "send" ? { payloadHash: m.payloadHash } : {}) }));
  return (
    <div className="card" style={{ marginTop: 12 }}>
      <div className="head" style={{ alignItems: "center" }}><p className="label">{KIND[m.kind]}</p><span className={`state ${tone}`}>{label}</span></div>
      {m.status === "scheduled" && m.sendsAt && <p className="note" style={{ marginTop: 12 }}><b>This will be sent without asking at {when(m.sendsAt)},</b> as you set in Settings. Press Don&apos;t send to stop it. If you change it, it will wait for your yes instead.</p>}
      {m.note ? <p className="note" style={{ marginTop: 12 }}>{m.note}</p>
        : dryRun && open && <p className="note" style={{ marginTop: 12 }}><b>Dry run.</b> Nothing will be sent. If you press Send, your yes is recorded and that is all. When sending is switched on, anything you want sent must be approved again.</p>}
      {m.kind === "offer" && (
        <>
          <label className="flabel" htmlFor={`o-${m.id}`}>Your offer, in pounds</label>
          <input id={`o-${m.id}`} className="field" style={{ maxWidth: 220 }} inputMode="numeric" value={offer} readOnly={!open || role !== "client"} onChange={(e) => setOffer(e.target.value)} />
        </>
      )}
      <span className="flabel">To</span>
      <div className="two" style={{ marginTop: 0, gap: 10 }}>
        <input className="field" aria-label="Their name" placeholder="Their name" value={toName} readOnly={!open} onChange={(e) => setToName(e.target.value.slice(0, 120))} />
        <input className="field" aria-label="Their email address" placeholder="name@agent.co.uk" type="email" value={toEmail} readOnly={!open} onChange={(e) => setToEmail(e.target.value)} />
      </div>
      <label className="flabel" htmlFor={`s-${m.id}`}>Subject</label>
      <input id={`s-${m.id}`} className="field" value={subject} readOnly={!open} onChange={(e) => setSubject(e.target.value.slice(0, 200))} />
      <label className="flabel" htmlFor={`b-${m.id}`}>Message</label>
      <textarea id={`b-${m.id}`} className="field" rows={rowsFor(body)} value={body} readOnly={!open} onChange={(e) => setBody(e.target.value.slice(0, 4000))} />
      {m.warnings.length > 0 && !dirty && <div className="panel" style={{ marginTop: 12 }}><p className="state waiting">Before you say yes</p><ul className="bul">{m.warnings.map((w) => <li key={w}>{cap(w)}.</li>)}</ul></div>}
      {m.problems.length > 0 && !dirty && open && <div className="panel" style={{ marginTop: 8 }}><p className="state failed">It cannot be sent yet</p><ul className="bul">{m.problems.map((p) => <li key={p}>{cap(p)}.</li>)}</ul></div>}
      {m.problems.length === 0 && !dirty && open && m.to && <p className="state done" style={{ marginTop: 10 }}>It passes every check.</p>}
      {m.kind === "offer" && <p className="small" style={{ marginTop: 10 }}>Every offer says &quot;subject to contract&quot;. Only you can set the figure.</p>}
      {open && (
        <div className="row" style={{ marginTop: 14 }}>
          {role === "client" && <button type="button" className="pill k" disabled={busy || dirty || !m.payloadHash || m.problems.length > 0 || m.status === "approved_not_sent" && dryRun} onClick={() => decide("send")}>{m.status === "scheduled" ? "Send now" : "Send"}</button>}
          <button type="button" className="pill" disabled={busy || !dirty} onClick={save}>Save changes</button>
          {role === "client" && <button type="button" className="pill" disabled={busy} onClick={() => decide("dont_send")}>Don&apos;t send</button>}
        </div>
      )}
      {said && <p role="status" className="state" style={{ marginTop: 10 }}>{said}</p>}
      {!said && m.reason && m.status !== "approved_not_sent" && WHY[m.reason] && <p className="small" style={{ marginTop: 10 }}>{WHY[m.reason]}</p>}
      {open && <p className="small" style={{ marginTop: 10 }}>{role === "client" ? "If you change anything, your yes is asked for again on the new words. It goes from your own mailbox, to this address and no other." : "Only the client can say yes to this."}</p>}
    </div>
  );
}

/** The same card for a letter to the owner of a house that is not on the market. Post only. */
function LetterCard({ l, role, dryRun, reload }: { l: Letter; role: Role; dryRun: boolean; reload: () => Promise<void> }) {
  const [name, setName] = useState(l.ownerName ?? "");
  const [address, setAddress] = useState(l.ownerAddress ?? "");
  const [title, setTitle] = useState(l.titleNumber ?? "");
  const [body, setBody] = useState(l.body);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const [seen, setSeen] = useState(l);
  if (seen !== l) { setSeen(l); setName(l.ownerName ?? ""); setAddress(l.ownerAddress ?? ""); setTitle(l.titleNumber ?? ""); setBody(l.body); }
  const open = ["draft", "scheduled", "waiting_for_you", "approved", "approved_not_sent"].includes(l.status);
  const titleDirty = name.trim() !== (l.ownerName ?? "") || address.trim() !== (l.ownerAddress ?? "") || title.trim().toUpperCase() !== (l.titleNumber ?? "");
  const dirty = titleDirty || body !== l.body;
  const [tone, label] = STATUS[l.status] ?? ["idle", l.status];
  const run = async (work: () => Promise<{ ok: boolean; status: number; body: { reason?: string; held?: string | null; status?: string; note?: string } }>) => {
    setBusy(true); setSaid("");
    const r = await work();
    setBusy(false);
    setSaid(r.ok ? (r.body.note ?? why(r.body.held ?? (r.body.status === "approved" ? r.body.reason : null))) : (r.status === 422 ? "Give the owner's name and their address, one line per line, ending with the postcode." : why(r.body.reason)));
    await reload();
  };
  const save = () => run(() => api("POST", `letters/${l.id}`, { body, ...(name.trim() && address.trim() ? { ownerName: name.trim(), ownerAddress: address.trim() } : {}), ...(title.trim() ? { titleNumber: title.trim() } : {}) }));
  const decide = (decision: "send" | "dont_send") => run(() => api("POST", `letters/${l.id}/decision`, { decision, ...(decision === "send" ? { payloadHash: l.payloadHash } : {}) }));
  return (
    <div className="card" style={{ marginTop: 12 }}>
      <div className="head" style={{ alignItems: "center" }}><p className="label">Letter to the owner</p><span className={`state ${tone}`}>{label.replace("sent", "posted").replace("Sent", "Posted").replace("send", "post")}</span></div>
      {l.note ? <p className="note" style={{ marginTop: 12 }}>{l.note}</p>
        : l.status === "scheduled" && l.sendsAt ? <p className="note" style={{ marginTop: 12 }}><b>This will be posted without asking at {when(l.sendsAt)},</b> as you set in Settings. Press Don&apos;t post to stop it. If you change it, it will wait for your yes instead.</p>
        : dryRun && open && <p className="note" style={{ marginTop: 12 }}><b>Dry run.</b> Nothing will be posted. If you press Post it, your yes is recorded and that is all.</p>}
      {l.notes.map((n) => <p key={n} className="small" style={{ marginTop: 10 }}>{n}</p>)}
      <p className="label sec">{l.toTheOwner ? "Addressed to The Owner" : "The owner, from the title register"}</p>
      <p style={{ marginTop: 6, fontSize: 14 }}>{l.toTheOwner
        ? "This letter goes to The Owner at the house's own address. No title was looked up and no name is held. If you have the owner's name and address from the title, type them here instead. By post only: there is nowhere to put an email address or a telephone number."
        : "Type the owner's name and address exactly as the title gives them. By post only: there is nowhere to put an email address or a telephone number."}</p>
      <div className="two" style={{ marginTop: 4, gap: 10 }}>
        <div>
          <label className="flabel" htmlFor={`n-${l.id}`}>Owner&apos;s name</label>
          <input id={`n-${l.id}`} className="field" placeholder="As on the title" value={name} readOnly={!open} onChange={(e) => setName(e.target.value.slice(0, 120))} />
          <label className="flabel" htmlFor={`t-${l.id}`}>Title number (if you have it)</label>
          <input id={`t-${l.id}`} className="field" value={title} readOnly={!open} onChange={(e) => setTitle(e.target.value.slice(0, 30))} />
        </div>
        <div>
          <label className="flabel" htmlFor={`a-${l.id}`}>Address to post to, one line per line</label>
          <textarea id={`a-${l.id}`} className="field" rows={4} placeholder={"House and street\nTown\nPostcode"} value={address} readOnly={!open} onChange={(e) => setAddress(e.target.value.slice(0, 600))} />
        </div>
      </div>
      <label className="flabel" htmlFor={`lb-${l.id}`}>The letter</label>
      <textarea id={`lb-${l.id}`} className="field" rows={rowsFor(body)} value={body} readOnly={!open} onChange={(e) => setBody(e.target.value.slice(0, 4000))} />
      {l.problems.length > 0 && !dirty && open && <div className="panel" style={{ marginTop: 8 }}><p className="state failed">It cannot be posted yet</p><ul className="bul">{l.problems.map((p) => <li key={p}>{cap(p)}.</li>)}</ul></div>}
      {l.problems.length === 0 && !dirty && open && l.payloadHash && <p className="state done" style={{ marginTop: 10 }}>It passes every check. <a className="link" href={`/api/house/v1/property/letters/${l.id}/pdf`} target="_blank" rel="noreferrer">See it as it would be printed</a></p>}
      {open && (
        <div className="row" style={{ marginTop: 14 }}>
          {role === "client" && <button type="button" className="pill k" disabled={busy || dirty || !l.payloadHash || l.problems.length > 0 || l.status === "approved_not_sent" && dryRun} onClick={() => decide("send")}>{l.status === "scheduled" ? "Post it now" : "Post it"}</button>}
          <button type="button" className="pill" disabled={busy || !dirty} onClick={save}>Save changes</button>
          {role === "client" && <button type="button" className="pill" disabled={busy} onClick={() => decide("dont_send")}>Don&apos;t post</button>}
        </div>
      )}
      {said && <p role="status" className="state" style={{ marginTop: 10 }}>{said}</p>}
    </div>
  );
}

/** The viewings of one house, and a plain way to write one down. A record only: nothing is sent to anyone, in dry run or not. */
function Viewings({ h, reload }: { h: Place; reload: () => Promise<void> }) {
  const [at, setAt] = useState("");
  const [how, setHow] = useState<Viewing["how"]>(h.market === "on" ? "agent" : "owner");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const viewings = h.viewings ?? [];
  const run = async (work: () => Promise<{ ok: boolean; status: number; body: { reason?: string } }>) => {
    setBusy(true); setSaid("");
    const r = await work();
    setBusy(false);
    if (!r.ok) setSaid(r.status === 422 ? BAD_TIME : why(r.body.reason));
    await reload();
    return r.ok;
  };
  const record = async () => {
    const time = new Date(at);
    if (Number.isNaN(time.getTime())) return setSaid(BAD_TIME);
    if (await run(() => api("POST", `houses/${h.id}/viewings`, { at: time.toISOString(), how }))) setAt("");
  };
  const close = (v: Viewing, status: "done" | "cancelled") => run(() => api("POST", `viewings/${v.id}`, { status }));
  return (
    <div className="card" style={{ marginTop: 12 }}>
      <p className="label">Viewings</p>
      {viewings.length === 0 ? <p style={{ marginTop: 6, fontSize: 14 }}>None recorded yet.</p> : (
        <table style={{ marginTop: 4 }}><tbody>
          {viewings.map((v) => {
            const [tone, label] = VIEWING[v.status] ?? ["idle", v.status];
            return (
              <tr key={v.id}>
                <td>
                  {viewingTime(v.at)}
                  <div className="small">{HOW[v.how] ?? v.how}</div>
                  {v.status === "booked" && (
                    <div className="row" style={{ marginTop: 8 }}>
                      <button type="button" className="pill s" disabled={busy} onClick={() => close(v, "done")}>Mark as done</button>
                      <button type="button" className="pill s" disabled={busy} onClick={() => close(v, "cancelled")}>Cancel viewing</button>
                    </div>
                  )}
                </td>
                <td className="r"><span className={`state ${tone}`}>{label}</span></td>
              </tr>
            );
          })}
        </tbody></table>
      )}
      {h.decision?.decision === "pass" ? <p className="small" style={{ marginTop: 10 }}>This house was passed on, so no new viewing can be recorded for it.</p> : (
        <>
          <label className="flabel" htmlFor="viewing-at">Record a viewing: its date and time</label>
          <input id="viewing-at" className="field" style={{ maxWidth: 280 }} type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
          <span className="flabel">How it came about</span>
          <div className="row">{HOW_CHOICES.map(([id, label]) => <button key={id} type="button" aria-pressed={how === id} className={`pill s${how === id ? " k" : ""}`} onClick={() => setHow(id)}>{label}</button>)}</div>
          <div className="row" style={{ marginTop: 14 }}><button type="button" className="pill s k" disabled={busy || !at} onClick={record}>Record viewing</button></div>
        </>
      )}
      {said && <p role="alert" className="state failed" style={{ marginTop: 10 }}>{said}</p>}
      <p className="small" style={{ marginTop: 10 }}>This is a record for you. Nothing is sent to anyone. Once a viewing is marked as done or cancelled, that cannot be changed.</p>
    </div>
  );
}

/**
 * One house or lead, opened. With a full sheet it is the deal sheet; a lead with none is shown as a lead, and so is
 * a house that has both when it was opened from the leads (`asLead`), with a way through to its sheet.
 */
function DealSheet({ id, role, dryRun, asLead, back, changed }: { id: string; role: Role; dryRun: boolean; asLead: boolean; back: () => void; changed: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [missing, setMissing] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [said, setSaid] = useState("");
  const [busy, setBusy] = useState(false);
  const [agentName, setAgentName] = useState("");
  const [agentEmail, setAgentEmail] = useState("");
  const fetchDetail = useCallback(() => api<Detail>("GET", `houses/${id}`), [id]);
  const apply = useCallback((r: Awaited<ReturnType<typeof fetchDetail>>) => { if (r.ok) setDetail(r.body); else setMissing(true); }, []);
  const load = useCallback(async () => apply(await fetchDetail()), [apply, fetchDetail]);
  useEffect(() => {
    let live = true;
    void fetchDetail().then((r) => { if (live) apply(r); });
    return () => { live = false; };
  }, [apply, fetchDetail]);
  // Back to where it was opened from: the leads, unless the room was on its short list.
  const backLabel = asLead && (!detail || detail.house.lead) ? "All leads" : "All houses";
  if (missing) return <main className="wrap"><button type="button" className="link" onClick={back}>All houses</button><p className="lede">That house could not be found.</p></main>;
  if (!detail) return <main className="wrap"><p className="small">Loading the house…</p></main>;
  const opened = detail.house;
  const reload = async () => { await load(); changed(); };
  const live = (statuses: string[]) => (x: { status: string }) => statuses.includes(x.status);
  const shownMessages = detail.messages.filter(live(["draft", "waiting_for_you", "approved", "approved_not_sent", "sending", "sent", "failed"]));
  const shownLetters = detail.letters.filter(live(["draft", "waiting_for_you", "approved", "approved_not_sent", "sending", "sent", "failed"]));
  const cards = (
    <>
      {shownMessages.map((m) => <MessageCard key={m.id} m={m} role={role} dryRun={dryRun} reload={reload} />)}
      {shownLetters.map((l) => <LetterCard key={l.id} l={l} role={role} dryRun={dryRun} reload={reload} />)}
    </>
  );
  const sheet = opened.sheet;
  if (opened.lead && (!sheet || (asLead && !sheetOpen))) {
    return (
      <LeadSheet h={{ ...opened, lead: opened.lead }} role={role} back={back} backLabel={backLabel} reload={reload} openSheet={sheet ? () => setSheetOpen(true) : null}>
        {cards}
        <Viewings h={opened} reload={reload} />
      </LeadSheet>
    );
  }
  if (!sheet || opened.price === null) return <main className="wrap"><button type="button" className="link" onClick={back}>{backLabel}</button><p className="lede">That house could not be found.</p></main>;
  const h: House = { ...opened, sheet, price: opened.price, priceKind: opened.priceKind ?? "" };
  const play = h.sheet.plays.find((p) => p.name === h.sheet.best) ?? h.sheet.plays[0];
  const act = async (work: () => Promise<{ ok: boolean; status: number; body: { reason?: string } }>, fail?: string) => {
    setBusy(true); setSaid("");
    const r = await work();
    setBusy(false);
    if (!r.ok) setSaid(fail && r.status === 422 ? fail : why(r.body.reason));
    await load(); changed();
    return r.ok;
  };
  const draft = (kind: string) => act(() => api("POST", `houses/${id}/messages`, { kind }));
  const decide = (decision: "interested" | "pass", reason?: string) => act(() => api("POST", `houses/${id}/decision`, { decision, ...(decision === "pass" ? { reason } : {}) }), "A pass needs a reason. Say why in a few words.");
  return (
    <main className="wrap">
      <button type="button" className="link" onClick={sheetOpen ? () => setSheetOpen(false) : back}>{sheetOpen ? "Back to the lead" : backLabel}</button>
      <div className="card" style={{ marginTop: 12 }}>
        <div className="head">
          <div>
            <p className="label">{h.market === "on" ? "On the market" : "Not on the market"}</p>
            <h1 style={{ marginTop: 6, fontSize: 30 }}>{h.address}, {h.postcode}</h1>
            <p className="small" style={{ marginTop: 6 }}>{meta(h)}{h.listingUrl && <> · <a className="link" style={{ fontWeight: 400 }} href={h.listingUrl} target="_blank" rel="noreferrer">see the listing</a></>}</p>
          </div>
          <div style={{ textAlign: "right" }}><div className="price" style={{ fontSize: 30 }}>{gbp(h.price)}</div><div className="small">{h.priceKind}</div></div>
        </div>
        <Ratings sell={h.sheet.sell_rating} profit={h.sheet.profit_rating} />
        {h.market === "off" && <p className="note sec">This house is not for sale. The price is our valuation of it today, not an asking price. The only way to reach the owner is a letter.</p>}
        <div className="sec">
          <p className="label">{h.market === "on" ? "Write to the estate agent" : "Write to the owner"}</p>
          <div className="row" style={{ marginTop: 8 }}>
            {h.market === "on" ? (
              <>
                <button type="button" className="pill" disabled={busy} onClick={() => draft("enquire")}>Enquire</button>
                <button type="button" className="pill" disabled={busy} onClick={() => draft("viewing")}>Book a viewing</button>
                <button type="button" className="pill" disabled={busy} onClick={() => draft("offer")}>Make an offer</button>
              </>
            ) : <button type="button" className="pill" disabled={busy} onClick={() => act(() => api("POST", `houses/${id}/letters`, {}))}>Send a letter</button>}
          </div>
          <p className="small" style={{ marginTop: 8 }}>{h.market === "on" ? "Each one opens a draft for you to read and change. Nothing is sent without your yes." : "By post only. It opens a draft for you to read and change. Nothing is posted without your yes."}</p>
        </div>
        {role === "client" && <YourDecision decision={h.decision} busy={busy} bad={said !== ""} decide={decide} cancel={() => setSaid("")} />}
        {said && <p role="alert" className="state failed" style={{ marginTop: 10 }}>{said}</p>}
      </div>

      <Viewings h={h} reload={reload} />

      {h.sheet.why && h.sheet.why.length > 0 && (
        <div className="card" style={{ marginTop: 12 }}>
          <p className="label">Why it&apos;s here</p>
          <ul className="bul">{h.sheet.why.map((w, i) => <li key={`${i}-${w}`}>{w}</li>)}</ul>
        </div>
      )}

      {h.sheet.seen && h.sheet.seen.length > 0 && (
        <div className="card" style={{ marginTop: 12 }}>
          <p className="label">What the photos show</p>
          <ul className="bul">{h.sheet.seen.map((w, i) => <li key={`${i}-${w}`}>{w}</li>)}</ul>
          {h.sheet.seen_note && <p className="small" style={{ marginTop: 6, color: "var(--muted)" }}>{h.sheet.seen_note}</p>}
        </div>
      )}

      {cards}

      {h.market === "on" && (
        <div className="card" style={{ marginTop: 12 }}>
          <p className="label">Estate agent</p>
          {h.agent
            ? <p style={{ marginTop: 6, fontSize: 14 }}>{h.agent.name ? `${h.agent.name}, ` : ""}{h.agent.email} <span className="small">({h.agent.source === "import" ? "came with your list" : "typed in"})</span></p>
            : <p style={{ marginTop: 6, fontSize: 14 }}>Not given yet. Type the agent&apos;s email address from the listing: we never look one up or guess one.</p>}
          <div className="two" style={{ marginTop: 4, gap: 10 }}>
            <div><label className="flabel" htmlFor="agent-name">Their name (if you know it)</label><input id="agent-name" className="field" placeholder="Their name" value={agentName} onChange={(e) => setAgentName(e.target.value.slice(0, 120))} /></div>
            <div><label className="flabel" htmlFor="agent-email">Their email address</label><input id="agent-email" className="field" type="email" placeholder="name@agent.co.uk" value={agentEmail} onChange={(e) => setAgentEmail(e.target.value)} /></div>
          </div>
          <div className="row" style={{ marginTop: 12 }}>
            <button type="button" className="pill s k" disabled={busy || !agentEmail.trim()} onClick={async () => { if (await act(() => api("POST", `houses/${id}/agent`, { name: agentName.trim() || undefined, email: agentEmail.trim() }), "That email address does not look right.")) { setAgentName(""); setAgentEmail(""); } }}>Save</button>
          </div>
        </div>
      )}

      {play && (
        <div className="card" style={{ marginTop: 12 }}>
          <div className="two" style={{ marginTop: 0 }}>
            <div>
              <p className="label">The play: {play.name}</p>
              <p style={{ marginTop: 6, fontSize: 14 }}>Value after works: {play.value_note.replace(/^done up: /, "")}.</p>
              <p className="small" style={{ marginTop: 4 }}>{cap(h.sheet.worth_note)}: worth {gbp(h.sheet.worth_now)} as it stands.{play.tested ? ` ${cap(play.tested)}.` : ""}</p>
              <p className="label sec">Watch for</p>
              <ul className="bul">{(h.sheet.checks.length ? h.sheet.checks : ["Nothing specific on record."]).map((c) => <li key={c}>{cap(c)}</li>)}</ul>
              <p className="label sec">Same street, sold since 2024</p>
              <table style={{ marginTop: 4 }}><tbody>
                {h.sheet.street_sales.length === 0 ? <tr><td className="small">None on this street.</td></tr>
                  : h.sheet.street_sales.slice(0, 4).map(([a, d, p], i) => <tr key={`${a}-${d}-${i}`}><td>{a}</td><td className="r">{d}</td><td className="r">{gbp(p)}</td></tr>)}
              </tbody></table>
            </div>
            <div>
              <p className="label">The numbers {h.market === "on" ? "at asking" : "at its value today"}</p>
              <div style={{ marginTop: 4 }}><Numbers play={play} levels={h.sheet.max_at} /></div>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

const FILTERS = [["all", "All"], ["on", "On the market"], ["off", "Not on the market"], ["interested", "Interested"], ["pass", "Passed"]] as const;

/**
 * `initialHouse`: a house or a lead to open straight away (from ?house= in the address), so one can be linked to.
 * The room opens on the leads when there are any; the short list (the houses with a full costed sheet) is one press away.
 */
export function PropertyRoom({ role, who, initialHouse = null, shortList = false, initialBatch = null }: { role: Role; who: string; initialHouse?: string | null; shortList?: boolean; initialBatch?: string | null }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [counts, setCounts] = useState<LeadCounts | null>(null);
  const [problem, setProblem] = useState("");
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>("all");
  const [openId, setOpenId] = useState<string | null>(initialHouse && /^[0-9a-f-]{36}$/i.test(initialHouse) ? initialHouse : null);
  // Which of the two lists is shown, once the client has chosen; until then, the leads if there are any.
  const [chosen, setChosen] = useState<"leads" | "short" | null>(shortList ? "short" : null);
  const [all, setAll] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  // When the list was last read: what counts as "coming up" is judged against this, not against the clock on each draw.
  const [asOf, setAsOf] = useState(0);
  const fetchList = useCallback(() => api<Listing>("GET", "houses"), []);
  // A runner from before there were leads answers 404 here: the room then has its short list and nothing else.
  const fetchCounts = useCallback(() => api<{ counts: LeadCounts }>("GET", "leads/counts"), []);
  const apply = useCallback((r: Awaited<ReturnType<typeof fetchList>>) => {
    if (r.ok) { setListing(r.body); setAsOf(Date.now()); setProblem(""); }
    else setProblem(r.status === 401 ? "You are signed out. Sign in again." : r.status === 404 ? "There is no Property room here." : "Your houses could not be loaded just now. Try again in a moment.");
  }, []);
  const load = useCallback(async () => {
    const [list, leads] = await Promise.all([fetchList(), fetchCounts()]);
    apply(list);
    if (leads.ok) setCounts(leads.body.counts);
  }, [apply, fetchList, fetchCounts]);
  useEffect(() => {
    let live = true;
    void Promise.all([fetchList(), fetchCounts()]).then(([list, leads]) => { if (live) { apply(list); if (leads.ok) setCounts(leads.body.counts); } });
    return () => { live = false; };
  }, [apply, fetchList, fetchCounts]);
  const dryRun = listing?.mode !== "live";
  const bar = (
    <header className="bar">
      <div className="brand">The White House<span>Property</span></div>
      <div className="who"><span className="name">{who}</span>{listing && <><span className={`state ${dryRun ? "waiting" : "done"}`}>{dryRun ? "Dry run: nothing is sent" : "Sending is on"}</span></>}</div>
    </header>
  );
  const houses = listing?.houses ?? [];
  const leads = counts ? counts.total + counts.offList : 0;
  const view: "leads" | "short" = leads === 0 ? "short" : (chosen ?? "leads");
  if (openId) return <div className="prop">{bar}<DealSheet key={openId} id={openId} role={role} dryRun={dryRun} asLead={chosen !== "short"} back={() => setOpenId(null)} changed={() => void load()} /></div>;
  const match = (h: House) => filter === "all" || (filter === "on" || filter === "off" ? h.market === filter : h.decision?.decision === filter);
  const countOf = (f: string) => houses.filter((h) => f === "all" || (f === "on" || f === "off" ? h.market === f : h.decision?.decision === f)).length;
  const shown = houses.filter(match);
  const groups: [string, House[]][] = [["On the market", shown.filter((h) => h.market === "on")], ["Not on the market", shown.filter((h) => h.market === "off")]];
  const limit = all ? Infinity : 8;
  // Viewings that are booked and still to come, soonest first, whatever the filter shows: of every house and lead when the runner says, else of the short list.
  const fromHouses = houses.flatMap((h) => (h.viewings ?? []).filter((v) => v.status === "booked" && new Date(v.at).getTime() >= asOf).map((v) => ({ id: v.id, propertyId: h.id, at: v.at, how: v.how as string, address: h.address, postcode: h.postcode }))).sort((a, b) => a.at.localeCompare(b.at));
  const comingUp = listing?.comingUp ?? { total: fromHouses.length, viewings: fromHouses.slice(0, 5) };
  const links = <p className="small" style={{ marginTop: 18 }}><a className="link" href="/house/property/templates">Your wording</a> · <a className="link" href="/house/property/settings">Settings</a> · <a className="link" href="/house/property/summary">Weekly summaries</a></p>;
  const ratingsNote = listing?.ratingsNote && (
    <div style={{ marginTop: 8 }}>
      <button type="button" className="link" aria-expanded={noteOpen} aria-controls="ratings-note" onClick={() => setNoteOpen(!noteOpen)}>What the ratings mean</button>
      {noteOpen && <p id="ratings-note" className="small" style={{ marginTop: 6, maxWidth: "70ch", color: "var(--muted)" }}>{listing.ratingsNote}</p>}
    </div>
  );
  const upcoming = comingUp.viewings.length > 0 && (
    <div className="card" style={{ marginTop: 16 }}>
      <p className="label">Coming up</p>
      <table style={{ marginTop: 4 }}><tbody>
        {comingUp.viewings.slice(0, 5).map((v) => (
          <tr key={v.id}><td>{viewingTime(v.at)}<div className="small"><button type="button" className="link" style={{ fontWeight: 400, textAlign: "left" }} onClick={() => setOpenId(v.propertyId)}>{v.address}, {v.postcode}</button> · {(HOW[v.how] ?? v.how).toLowerCase()}</div></td></tr>
        ))}
      </tbody></table>
      {comingUp.total > 5 && <p className="small" style={{ marginTop: 8 }}>And {comingUp.total - 5} more.</p>}
    </div>
  );
  // The two lists, when the room has both: the leads, and the short list of houses with a full costed sheet.
  const lists = leads > 0 && houses.length > 0 && (
    <div className="filters">
      <button type="button" className={`pill s${view === "leads" ? " k" : ""}`} aria-pressed={view === "leads"} onClick={() => setChosen("leads")}>Leads {count(counts?.total ?? 0)}</button>
      <button type="button" className={`pill s${view === "short" ? " k" : ""}`} aria-pressed={view === "short"} onClick={() => setChosen("short")}>Short list with full sheets {count(houses.length)}</button>
    </div>
  );
  if (view === "leads" && counts && listing && !problem) {
    return (
      <div className="prop">
        {bar}
        <main className="wrap">
          <h1>Your leads.</h1>
          <p className="lede">{count(counts.total)} houses in your area, every one rated. {count(counts.markets.on)} are for sale; {count(counts.markets.off)} are not, and for those a letter goes to the owner only on your say. The best are first.</p>
          {ratingsNote}
          {lists}
          <Leads role={role} counts={counts} open={setOpenId} changed={() => void load()} afterBoard={upcoming} initialBatch={initialBatch && /^[0-9a-f-]{36}$/i.test(initialBatch) ? initialBatch : null} />
          {links}
        </main>
      </div>
    );
  }
  return (
    <div className="prop">
      {bar}
      <main className="wrap">
        <h1>Your houses.</h1>
        {problem ? <p className="lede" role="alert">{problem}</p> : !listing ? <p className="lede">Loading your houses…</p> : houses.length === 0 ? <p className="lede">No houses have been added to your room yet.</p> : (
          <>
            <p className="lede">{houses.length} houses that work on your numbers. {countOf("on")} are on the market; {countOf("off")} are not, and for those a letter goes to the owner only on your say.</p>
            {ratingsNote}
            {lists}
            {upcoming}
            <div className="filters">{FILTERS.map(([id, label]) => <button key={id} type="button" className={`pill s${filter === id ? " k" : ""}`} onClick={() => setFilter(id)}>{label} {countOf(id)}</button>)}</div>
            {groups.filter(([, list]) => list.length > 0).map(([label, list]) => (
              <div key={label}>
                <p className="label" style={{ marginTop: 22 }}>{label}</p>
                <ul className="grid c2" style={{ marginTop: 8 }}>{list.slice(0, limit).map((h) => <HouseCard key={h.id} h={h} open={() => setOpenId(h.id)} />)}</ul>
              </div>
            ))}
            {!all && groups.some(([, list]) => list.length > 8) && <p className="small" style={{ marginTop: 18 }}>Showing the first 8 of each. <button type="button" className="link" onClick={() => setAll(true)}>Show all</button></p>}
            {links}
          </>
        )}
      </main>
    </div>
  );
}
