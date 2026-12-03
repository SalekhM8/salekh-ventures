"use client";

/* The Property room: a client's houses, the deal sheet for each, Interested or Pass, the drafts of emails and
   letters with their yes, and a record of the viewings booked. Built to the static designs in white-house/design/property, class for class.

   Everything is read from, and done through, the site's own proxy (/api/house/...), which adds who is signed in on
   the server. Nothing here can send anything by itself: a yes is recorded by the runner, and in dry run that is all. */

import { useCallback, useEffect, useState } from "react";

type Role = "client" | "owner";
interface Play { name: string; value: number; value_note: string; numbers: { price: number; stamp_duty: number; legal: number; works: number; selling: number; all_in: number; fees?: number }; profit: number; max_price: number; break_even: number; tested: string }
interface Sheet { fa: number | null; type: string; worth_now: number; worth_note: string; plays: Play[]; best: string; checks: string[]; street_sales: [string, string, number][]; sell_rating?: number; profit_rating?: number; why?: string[]; seen?: string[]; seen_note?: string; max_at?: { label: string; per_m2: number; works: number; max_price: number }[] }
interface Decision { decision: "interested" | "pass"; reason: string | null; at: string }
interface Viewing { id: string; at: string; how: "agent" | "open" | "owner"; status: "booked" | "done" | "cancelled" }
interface House {
  id: string; address: string; postcode: string; market: "on" | "off"; price: number; priceKind: string; listingUrl: string | null;
  agent: { name: string | null; email: string; source: string } | null; sheet: Sheet; decision: Decision | null;
  open: { type: "email" | "letter"; id: string; kind: string | null; status: string }[];
  /** Absent only from a runner that does not record viewings yet. */
  viewings?: Viewing[];
}
interface Message { id: string; kind: "enquire" | "viewing" | "offer"; status: string; to: { name: string | null; email: string } | null; subject: string; body: string; offerAmount: number | null; problems: string[]; warnings: string[]; payloadHash: string | null; reason: string | null; note: string | null; auto?: boolean; sendsAt?: string | null }
interface Letter { auto?: boolean; sendsAt?: string | null; id: string; status: string; ownerName: string | null; ownerAddress: string | null; titleNumber: string | null; body: string; problems: string[]; notes: string[]; payloadHash: string | null; reason: string | null; note: string | null }
interface Detail { house: House; decisions: Decision[]; messages: Message[]; letters: Letter[] }
interface Listing { houses: House[]; ratingsNote?: string | null; mode: "dry_run" | "live"; mailbox: { connected: boolean }; post: { connected: boolean } }

const gbp = (n: number) => `£${Math.round(n).toLocaleString("en-GB")}`;
const TYPE: Record<string, string> = { T: "Terraced", S: "Semi-detached", D: "Detached" };
/** Enough rows to show the whole text without scrolling, on a narrow screen too. */
const rowsFor = (text: string) => Math.min(40, Math.max(6, text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 34)), 1)));
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const meta = (h: House) => [TYPE[h.sheet.type] ?? h.sheet.type, h.sheet.fa ? `${h.sheet.fa} m²` : null, h.market === "on" ? "on the market" : "not on the market"].filter(Boolean).join(" · ");
const KIND: Record<string, string> = { enquire: "Enquiry email", viewing: "Viewing request", offer: "Offer email" };
const STATUS: Record<string, [string, string]> = {
  draft: ["idle", "Draft"], scheduled: ["waiting", "Goes without asking"], waiting_for_you: ["waiting", "Waiting for your yes"], approved: ["waiting", "Approved, not sent yet"], approved_not_sent: ["idle", "Approved, not sent"],
  sending: ["waiting", "Sending"], sent: ["done", "Sent"], failed: ["failed", "Failed to send"], not_sent: ["idle", "Not sent"],
};
/** Why something cannot go, in plain words. */
const WHY: Record<string, string> = {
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
const why = (reason: string | null | undefined) => (reason ? (WHY[reason] ?? "That could not be done. Try again.") : "");

async function api<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<{ ok: boolean; status: number; body: T & { reason?: string } }> {
  try {
    const res = await fetch(`/api/house/v1/property/${path}`, { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
    return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as T & { reason?: string } };
  } catch {
    return { ok: false, status: 0, body: {} as T & { reason?: string } };
  }
}

function Marks({ n }: { n: number }) {
  return <span className="marks" aria-hidden="true">{[1, 2, 3, 4, 5].map((i) => <i key={i} className={i <= n ? "f" : undefined} />)}</span>;
}
/** The two ratings out of five. Shown only when the list carries them. */
function Ratings({ sheet }: { sheet: Sheet }) {
  const ok = (n: unknown): n is number => typeof n === "number" && n >= 1 && n <= 5;
  if (!ok(sheet.sell_rating) && !ok(sheet.profit_rating)) return null;
  return (
    <div className="rates">
      {ok(sheet.sell_rating) && <div className="rate"><b>Likely to sell</b><Marks n={sheet.sell_rating} /><span>{sheet.sell_rating} of 5</span></div>}
      {ok(sheet.profit_rating) && <div className="rate"><b>Profit</b><Marks n={sheet.profit_rating} /><span>{sheet.profit_rating} of 5</span></div>}
    </div>
  );
}

function statusLine(h: House): [string, string] {
  const waiting = h.open.find((o) => o.status === "waiting_for_you");
  if (waiting) return ["waiting", waiting.type === "letter" ? "A letter is waiting for your yes" : `${waiting.kind === "offer" ? "An offer" : waiting.kind === "viewing" ? "A viewing request" : "An enquiry"} is waiting for your yes`];
  const going = h.open.find((o) => o.status === "scheduled");
  if (going) return ["waiting", going.type === "letter" ? "A letter will be posted without asking" : `${going.kind === "viewing" ? "A viewing request" : "An enquiry"} will go without asking`];
  if (h.decision?.decision === "pass") return ["idle", `Passed: ${h.decision.reason ?? ""}`];
  if (h.decision?.decision === "interested") return ["done", "Interested"];
  if (h.open.length > 0) return ["idle", "A draft is open"];
  return ["idle", "No decision yet"];
}

function HouseCard({ h, open }: { h: House; open: () => void }) {
  const play = h.sheet.plays[0];
  const [tone, line] = statusLine(h);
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
      <Ratings sheet={h.sheet} />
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
      <p className="label sec">The owner, from the title register</p>
      <p style={{ marginTop: 6, fontSize: 14 }}>Type the owner&apos;s name and address exactly as the title gives them. By post only: there is nowhere to put an email address or a telephone number.</p>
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
function Viewings({ h, reload }: { h: House; reload: () => Promise<void> }) {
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

function DealSheet({ id, role, dryRun, back, changed }: { id: string; role: Role; dryRun: boolean; back: () => void; changed: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [missing, setMissing] = useState(false);
  const [passing, setPassing] = useState(false);
  const [reason, setReason] = useState("");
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
  if (missing) return <main className="wrap"><button type="button" className="link" onClick={back}>All houses</button><p className="lede">That house could not be found.</p></main>;
  if (!detail) return <main className="wrap"><p className="small">Loading the house…</p></main>;
  const h = detail.house;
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
  const decide = (decision: "interested" | "pass") => act(() => api("POST", `houses/${id}/decision`, { decision, ...(decision === "pass" ? { reason } : {}) }), "A pass needs a reason. Say why in a few words.");
  const live = (statuses: string[]) => (x: { status: string }) => statuses.includes(x.status);
  const shownMessages = detail.messages.filter(live(["draft", "waiting_for_you", "approved", "approved_not_sent", "sending", "sent", "failed"]));
  const shownLetters = detail.letters.filter(live(["draft", "waiting_for_you", "approved", "approved_not_sent", "sending", "sent", "failed"]));
  return (
    <main className="wrap">
      <button type="button" className="link" onClick={back}>All houses</button>
      <div className="card" style={{ marginTop: 12 }}>
        <div className="head">
          <div>
            <p className="label">{h.market === "on" ? "On the market" : "Not on the market"}</p>
            <h1 style={{ marginTop: 6, fontSize: 30 }}>{h.address}, {h.postcode}</h1>
            <p className="small" style={{ marginTop: 6 }}>{meta(h)}{h.listingUrl && <> · <a className="link" style={{ fontWeight: 400 }} href={h.listingUrl} target="_blank" rel="noreferrer">see the listing</a></>}</p>
          </div>
          <div style={{ textAlign: "right" }}><div className="price" style={{ fontSize: 30 }}>{gbp(h.price)}</div><div className="small">{h.priceKind}</div></div>
        </div>
        <Ratings sheet={h.sheet} />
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
        {role === "client" && (
          <div className="sec rule">
            <p className="label">{passing ? "Pass on this house" : "Your decision"}</p>
            {passing ? (
              <>
                <label className="flabel" htmlFor="pass-reason">Why? It goes back to whoever makes your list, so the next one is better.</label>
                <textarea id="pass-reason" className={`field${said ? " bad" : ""}`} rows={3} value={reason} onChange={(e) => setReason(e.target.value.slice(0, 1000))} />
                <div className="row" style={{ marginTop: 14 }}>
                  <button type="button" className="pill k" disabled={busy || !reason.trim()} onClick={async () => { if (await decide("pass")) { setPassing(false); setReason(""); } }}>Pass on this house</button>
                  <button type="button" className="pill" onClick={() => { setPassing(false); setSaid(""); }}>Cancel</button>
                </div>
                <p className="small" style={{ marginTop: 10 }}>Anything drafted for this house is set aside and nothing is sent for it. You can change your mind later.</p>
              </>
            ) : (
              <>
                <div className="row" style={{ marginTop: 8 }}>
                  <button type="button" className={`pill${h.decision?.decision === "interested" ? " k" : ""}`} disabled={busy} onClick={() => decide("interested")}>Interested</button>
                  <button type="button" className={`pill${h.decision?.decision === "pass" ? " k" : ""}`} disabled={busy} onClick={() => setPassing(true)}>Pass</button>
                </div>
                {h.decision && <p className={`state ${h.decision.decision === "interested" ? "done" : "idle"}`} style={{ marginTop: 10 }}>{h.decision.decision === "interested" ? "You marked this house as interested." : `You passed on this house: ${h.decision.reason ?? ""}`}</p>}
              </>
            )}
          </div>
        )}
        {said && <p role="alert" className="state failed" style={{ marginTop: 10 }}>{said}</p>}
      </div>

      <Viewings h={h} reload={async () => { await load(); changed(); }} />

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

      {shownMessages.map((m) => <MessageCard key={m.id} m={m} role={role} dryRun={dryRun} reload={async () => { await load(); changed(); }} />)}
      {shownLetters.map((l) => <LetterCard key={l.id} l={l} role={role} dryRun={dryRun} reload={async () => { await load(); changed(); }} />)}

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

/** `initialHouse`: a house to open straight away (from ?house= in the address), so a deal sheet can be linked to. */
export function PropertyRoom({ role, who, initialHouse = null }: { role: Role; who: string; initialHouse?: string | null }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [problem, setProblem] = useState("");
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>("all");
  const [openId, setOpenId] = useState<string | null>(initialHouse && /^[0-9a-f-]{36}$/i.test(initialHouse) ? initialHouse : null);
  const [all, setAll] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  // When the list was last read: what counts as "coming up" is judged against this, not against the clock on each draw.
  const [asOf, setAsOf] = useState(0);
  const fetchList = useCallback(() => api<Listing>("GET", "houses"), []);
  const apply = useCallback((r: Awaited<ReturnType<typeof fetchList>>) => {
    if (r.ok) { setListing(r.body); setAsOf(Date.now()); setProblem(""); }
    else setProblem(r.status === 401 ? "You are signed out. Sign in again." : r.status === 404 ? "There is no Property room here." : "Your houses could not be loaded just now. Try again in a moment.");
  }, []);
  const load = useCallback(async () => apply(await fetchList()), [apply, fetchList]);
  useEffect(() => {
    let live = true;
    void fetchList().then((r) => { if (live) apply(r); });
    return () => { live = false; };
  }, [apply, fetchList]);
  const dryRun = listing?.mode !== "live";
  const bar = (
    <header className="bar">
      <div className="brand">The White House<span>Property</span></div>
      <div className="who"><span className="name">{who}</span>{listing && <><span className={`state ${dryRun ? "waiting" : "done"}`}>{dryRun ? "Dry run: nothing is sent" : "Sending is on"}</span></>}</div>
    </header>
  );
  if (openId) return <div className="prop">{bar}<DealSheet id={openId} role={role} dryRun={dryRun} back={() => setOpenId(null)} changed={() => void load()} /></div>;
  const houses = listing?.houses ?? [];
  const match = (h: House) => filter === "all" || (filter === "on" || filter === "off" ? h.market === filter : h.decision?.decision === filter);
  const count = (f: string) => houses.filter((h) => f === "all" || (f === "on" || f === "off" ? h.market === f : h.decision?.decision === f)).length;
  const shown = houses.filter(match);
  const groups: [string, House[]][] = [["On the market", shown.filter((h) => h.market === "on")], ["Not on the market", shown.filter((h) => h.market === "off")]];
  const limit = all ? Infinity : 8;
  // Viewings that are booked and still to come, soonest first, whatever the filter shows.
  const comingUp = houses.flatMap((h) => (h.viewings ?? []).filter((v) => v.status === "booked" && new Date(v.at).getTime() >= asOf).map((v) => ({ h, v }))).sort((a, b) => a.v.at.localeCompare(b.v.at));
  return (
    <div className="prop">
      {bar}
      <main className="wrap">
        <h1>Your houses.</h1>
        {problem ? <p className="lede" role="alert">{problem}</p> : !listing ? <p className="lede">Loading your houses…</p> : houses.length === 0 ? <p className="lede">No houses have been added to your room yet.</p> : (
          <>
            <p className="lede">{houses.length} houses that work on your numbers. {count("on")} are on the market; {count("off")} are not, and for those a letter goes to the owner only on your say.</p>
            {listing.ratingsNote && (
              <div style={{ marginTop: 8 }}>
                <button type="button" className="link" aria-expanded={noteOpen} aria-controls="ratings-note" onClick={() => setNoteOpen(!noteOpen)}>What the ratings mean</button>
                {noteOpen && <p id="ratings-note" className="small" style={{ marginTop: 6, maxWidth: "70ch", color: "var(--muted)" }}>{listing.ratingsNote}</p>}
              </div>
            )}
            {comingUp.length > 0 && (
              <div className="card" style={{ marginTop: 16 }}>
                <p className="label">Coming up</p>
                <table style={{ marginTop: 4 }}><tbody>
                  {comingUp.slice(0, 5).map(({ h, v }) => (
                    <tr key={v.id}><td>{viewingTime(v.at)}<div className="small"><button type="button" className="link" style={{ fontWeight: 400, textAlign: "left" }} onClick={() => setOpenId(h.id)}>{h.address}, {h.postcode}</button> · {(HOW[v.how] ?? v.how).toLowerCase()}</div></td></tr>
                  ))}
                </tbody></table>
                {comingUp.length > 5 && <p className="small" style={{ marginTop: 8 }}>And {comingUp.length - 5} more.</p>}
              </div>
            )}
            <div className="filters">{FILTERS.map(([id, label]) => <button key={id} type="button" className={`pill s${filter === id ? " k" : ""}`} onClick={() => setFilter(id)}>{label} {count(id)}</button>)}</div>
            {groups.filter(([, list]) => list.length > 0).map(([label, list]) => (
              <div key={label}>
                <p className="label" style={{ marginTop: 22 }}>{label}</p>
                <ul className="grid c2" style={{ marginTop: 8 }}>{list.slice(0, limit).map((h) => <HouseCard key={h.id} h={h} open={() => setOpenId(h.id)} />)}</ul>
              </div>
            ))}
            {!all && groups.some(([, list]) => list.length > 8) && <p className="small" style={{ marginTop: 18 }}>Showing the first 8 of each. <button type="button" className="link" onClick={() => setAll(true)}>Show all</button></p>}
            <p className="small" style={{ marginTop: 18 }}><a className="link" href="/house/property/templates">Your wording</a> · <a className="link" href="/house/property/settings">Settings</a> · <a className="link" href="/house/property/summary">Weekly summaries</a></p>
          </>
        )}
      </main>
    </div>
  );
}
