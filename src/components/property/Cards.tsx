"use client";

/* What is in hand for one house, each as a white card inside its sheet: an email to the estate agent, a letter, the
   viewings, the agent's details. And the letters prepared together, which take the sheet's place while they are read.

   Nothing here can send anything by itself: a yes is recorded by the runner, and in dry run that is all. */

import { useState } from "react";
import { api, cap, count, HOW, plural, viewingTime, when, why, WHY, type Answered, type Batch, type Letter, type Message, type Opened, type Role, type Viewing } from "./common";

/** Enough rows to show the whole text without scrolling, on a narrow screen too. */
const rowsFor = (text: string) => Math.min(40, Math.max(6, text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 44)), 1)));
const KIND: Record<string, string> = { enquire: "Enquiry to the agent", viewing: "Viewing request to the agent", offer: "Offer to the agent" };
const STATUS: Record<string, [string, string]> = {
  draft: ["q", "Draft"], scheduled: ["w", "Goes without asking"], waiting_for_you: ["w", "Waiting for your yes"], approved: ["w", "Approved, not sent yet"], approved_not_sent: ["q", "Approved, not sent"],
  sending: ["w", "Sending"], sent: ["g", "Sent"], failed: ["b", "Failed to send"], not_sent: ["q", "Not sent"],
};
const OPEN = ["draft", "scheduled", "waiting_for_you", "approved", "approved_not_sent"];
type Outcome = Answered<{ held?: string | null; status?: string; note?: string }>;

function Lines({ label, items }: { label: string; items: string[] }) {
  return <div><h3>{label}</h3><ul className="reasons">{items.map((p) => <li key={p}>{cap(p)}.</li>)}</ul></div>;
}

/** The draft-and-approve card for one email. */
export function MessageCard({ m, role, dryRun, reload }: { m: Message; role: Role; dryRun: boolean; reload: () => Promise<void> }) {
  const [subject, setSubject] = useState(m.subject);
  const [body, setBody] = useState(m.body);
  const [toName, setToName] = useState(m.to?.name ?? "");
  const [toEmail, setToEmail] = useState(m.to?.email ?? "");
  const [offer, setOffer] = useState(m.offerAmount === null ? "" : String(m.offerAmount));
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const [seen, setSeen] = useState(m);
  if (seen !== m) { setSeen(m); setSubject(m.subject); setBody(m.body); setToName(m.to?.name ?? ""); setToEmail(m.to?.email ?? ""); setOffer(m.offerAmount === null ? "" : String(m.offerAmount)); }
  const open = OPEN.includes(m.status);
  const amount = offer.trim() === "" ? null : Number(offer.replace(/[£,\s]/g, ""));
  const dirty = subject !== m.subject || body !== m.body || toEmail.trim() !== (m.to?.email ?? "") || toName.trim() !== (m.to?.name ?? "") || (m.kind === "offer" && amount !== m.offerAmount);
  const [tone, label] = STATUS[m.status] ?? ["q", m.status];
  const run = async (work: () => Promise<Outcome>) => {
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
    <div className="inset stack">
      <div className="sheethead" style={{ alignItems: "center" }}><h3>{KIND[m.kind]}</h3><span className={`pill ${tone}`}>{label}</span></div>
      {m.status === "scheduled" && m.sendsAt && <p className="small"><b>This will be sent without asking at {when(m.sendsAt)},</b> as you set in Settings. Press Don&apos;t send to stop it. If you change it, it will wait for your yes instead.</p>}
      {m.note ? <p className="small">{m.note}</p>
        : dryRun && open && <p className="small"><b>Dry run.</b> Nothing will be sent. If you press Send, your yes is recorded and that is all. When sending is switched on, anything you want sent must be approved again.</p>}
      {m.kind === "offer" && <label style={{ maxWidth: 240 }}>Your offer, in pounds<input inputMode="numeric" value={offer} readOnly={!open || role !== "client"} onChange={(e) => setOffer(e.target.value)} /></label>}
      <div className="fields-grid">
        <label>The agent&apos;s name<input placeholder="Their name" value={toName} readOnly={!open} onChange={(e) => setToName(e.target.value.slice(0, 120))} /></label>
        <label>The agent&apos;s email address<input placeholder="name@agent.co.uk" type="email" value={toEmail} readOnly={!open} onChange={(e) => setToEmail(e.target.value)} /></label>
      </div>
      <label>Subject<input value={subject} readOnly={!open} onChange={(e) => setSubject(e.target.value.slice(0, 200))} /></label>
      <label>Message<textarea rows={rowsFor(body)} value={body} readOnly={!open} onChange={(e) => setBody(e.target.value.slice(0, 4000))} /></label>
      {m.warnings.length > 0 && !dirty && <Lines label="Before you say yes" items={m.warnings} />}
      {m.problems.length > 0 && !dirty && open && <Lines label="It cannot be sent yet" items={m.problems} />}
      {m.problems.length === 0 && !dirty && open && m.to && <p className="small">It passes every check.</p>}
      {m.kind === "offer" && <p className="small">Every offer says &quot;subject to contract&quot;. Only you can set the figure.</p>}
      {open && (
        <div className="actions">
          {role === "client" && <button type="button" className="btn primary" disabled={busy || dirty || !m.payloadHash || m.problems.length > 0 || m.status === "approved_not_sent" && dryRun} onClick={() => decide("send")}>{m.status === "scheduled" ? "Send now" : "Send"}</button>}
          <button type="button" className="btn" disabled={busy || !dirty} onClick={save}>Save changes</button>
          {role === "client" && <button type="button" className="btn" disabled={busy} onClick={() => decide("dont_send")}>Don&apos;t send</button>}
        </div>
      )}
      {said && <p role="status"><b>{said}</b></p>}
      {!said && m.reason && m.status !== "approved_not_sent" && WHY[m.reason] && <p className="small">{WHY[m.reason]}</p>}
      {open && <p className="small">{role === "client" ? "If you change anything, your yes is asked for again on the new words. It goes from your own mailbox, to this address and no other." : "Only the client can say yes to this."}</p>}
    </div>
  );
}

/** The same card for a letter about a house that is not on the market. Post only. */
export function LetterCard({ l, role, dryRun, reload }: { l: Letter; role: Role; dryRun: boolean; reload: () => Promise<void> }) {
  const [name, setName] = useState(l.toTheOwner ? "" : (l.ownerName ?? ""));
  const [address, setAddress] = useState(l.toTheOwner ? "" : (l.ownerAddress ?? ""));
  const [title, setTitle] = useState(l.titleNumber ?? "");
  const [body, setBody] = useState(l.body);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const [seen, setSeen] = useState(l);
  const [named, setNamed] = useState(!l.toTheOwner);
  if (seen !== l) { setSeen(l); setName(l.toTheOwner ? "" : (l.ownerName ?? "")); setAddress(l.toTheOwner ? "" : (l.ownerAddress ?? "")); setTitle(l.titleNumber ?? ""); setBody(l.body); setNamed(!l.toTheOwner); }
  const open = OPEN.includes(l.status);
  const was = { name: l.toTheOwner ? "" : (l.ownerName ?? ""), address: l.toTheOwner ? "" : (l.ownerAddress ?? "") };
  const titleDirty = name.trim() !== was.name || address.trim() !== was.address || title.trim().toUpperCase() !== (l.titleNumber ?? "");
  const dirty = titleDirty || body !== l.body;
  const [tone, label] = STATUS[l.status] ?? ["q", l.status];
  const run = async (work: () => Promise<Outcome>) => {
    setBusy(true); setSaid("");
    const r = await work();
    setBusy(false);
    setSaid(r.ok ? (r.body.note ?? why(r.body.held ?? (r.body.status === "approved" ? r.body.reason : null))) : (r.status === 422 ? "Give the name and the address to post to, one line per line, ending with the postcode." : why(r.body.reason)));
    await reload();
  };
  const save = () => run(() => api("POST", `letters/${l.id}`, { body, ...(name.trim() && address.trim() ? { ownerName: name.trim(), ownerAddress: address.trim() } : {}), ...(title.trim() ? { titleNumber: title.trim() } : {}) }));
  const decide = (decision: "send" | "dont_send") => run(() => api("POST", `letters/${l.id}/decision`, { decision, ...(decision === "send" ? { payloadHash: l.payloadHash } : {}) }));
  return (
    <div className="inset stack">
      <div className="sheethead" style={{ alignItems: "center" }}><h3>{l.toTheOwner ? "Letter to The Owner" : "Letter"}</h3><span className={`pill ${tone}`}>{label.replace("sent", "posted").replace("Sent", "Posted").replace("send", "post")}</span></div>
      {l.note ? <p className="small">{l.note}</p>
        : l.status === "scheduled" && l.sendsAt ? <p className="small"><b>This will be posted without asking at {when(l.sendsAt)},</b> as you set in Settings. Press Don&apos;t post to stop it. If you change it, it will wait for your yes instead.</p>
        : dryRun && open && <p className="small"><b>Dry run.</b> Nothing will be posted. If you press Post it, your yes is recorded and that is all.</p>}
      {l.notes.map((n) => <p key={n} className="small">{n}</p>)}
      {l.toTheOwner && <p>This letter goes to The Owner at the house&apos;s own address. By post only.{open && !named && <> <button type="button" className="linkbtn" onClick={() => setNamed(true)}>Address it to a name from the title instead</button></>}</p>}
      {named && (
        <>
          {!l.toTheOwner && <p>Type the name and address exactly as the title gives them. By post only: there is nowhere to put an email address or a telephone number.</p>}
          <div className="fields-grid">
            <div className="stack">
              <label>Name, as on the title<input value={name} readOnly={!open} onChange={(e) => setName(e.target.value.slice(0, 120))} /></label>
              <label>Title number, if you have it<input value={title} readOnly={!open} onChange={(e) => setTitle(e.target.value.slice(0, 30))} /></label>
            </div>
            <label>Address to post to, one line per line<textarea rows={4} placeholder={"House and street\nTown\nPostcode"} value={address} readOnly={!open} onChange={(e) => setAddress(e.target.value.slice(0, 600))} /></label>
          </div>
        </>
      )}
      <label>The letter<textarea rows={rowsFor(body)} value={body} readOnly={!open} onChange={(e) => setBody(e.target.value.slice(0, 4000))} /></label>
      {l.problems.length > 0 && !dirty && open && <Lines label="It cannot be posted yet" items={l.problems} />}
      {l.problems.length === 0 && !dirty && open && l.payloadHash && <p className="small">It passes every check. <a href={`/api/house/v1/property/letters/${l.id}/pdf`} target="_blank" rel="noreferrer">See it as it would be printed</a></p>}
      {open && (
        <div className="actions">
          {role === "client" && <button type="button" className="btn primary" disabled={busy || dirty || !l.payloadHash || l.problems.length > 0 || l.status === "approved_not_sent" && dryRun} onClick={() => decide("send")}>{l.status === "scheduled" ? "Post it now" : "Post it"}</button>}
          <button type="button" className="btn" disabled={busy || !dirty} onClick={save}>Save changes</button>
          {role === "client" && <button type="button" className="btn" disabled={busy} onClick={() => decide("dont_send")}>Don&apos;t post</button>}
        </div>
      )}
      {said && <p role="status"><b>{said}</b></p>}
      {open && role !== "client" && <p className="small">Only the client can say yes to this.</p>}
    </div>
  );
}

const HOW_CHOICES: [Viewing["how"], string][] = [["agent", "The agent confirmed it"], ["open", "An open viewing"], ["owner", "The owner agreed"]];
const VIEWING: Record<string, [string, string]> = { booked: ["w", "Booked"], done: ["g", "Done"], cancelled: ["q", "Cancelled"] };
const BAD_TIME = "Give the date and time. It can be up to 30 days ago or up to 12 months ahead.";

/** The viewings of one house, and a plain way to write one down. A record only: nothing is sent to anyone, in dry run or not. */
export function Viewings({ h, reload }: { h: Opened; reload: () => Promise<void> }) {
  const [at, setAt] = useState("");
  const [how, setHow] = useState<Viewing["how"]>(h.market === "on" ? "agent" : "owner");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const viewings = h.viewings ?? [];
  const run = async (work: () => Promise<Answered<unknown>>) => {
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
    <div className="inset stack">
      <h3>Viewings</h3>
      {viewings.length > 0 && (
        <table style={{ marginTop: 0 }}><tbody>
          {viewings.map((v) => {
            const [tone, label] = VIEWING[v.status] ?? ["q", v.status];
            return (
              <tr key={v.id}>
                <td>
                  {viewingTime(v.at)}
                  <div className="small">{HOW[v.how] ?? v.how}</div>
                  {v.status === "booked" && (
                    <div className="actions" style={{ marginTop: 8 }}>
                      <button type="button" className="linkbtn" disabled={busy} onClick={() => close(v, "done")}>Mark as done</button>
                      <button type="button" className="linkbtn" disabled={busy} onClick={() => close(v, "cancelled")}>Cancel viewing</button>
                    </div>
                  )}
                </td>
                <td><span className={`pill ${tone}`}>{label}</span></td>
              </tr>
            );
          })}
        </tbody></table>
      )}
      {h.decision?.decision === "pass" ? <p className="small">You passed on this house, so no new viewing can be recorded for it.</p> : (
        <>
          <div className="fields-grid">
            <label>Record a viewing: its date and time<input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} /></label>
            <label>How it came about<select value={how} onChange={(e) => setHow(e.target.value as Viewing["how"])}>{HOW_CHOICES.map(([id, text]) => <option key={id} value={id}>{text}</option>)}</select></label>
          </div>
          <div className="actions"><button type="button" className="btn" disabled={busy || !at} onClick={record}>Record viewing</button><span className="small">A record for you. Nothing is sent to anyone.</span></div>
        </>
      )}
      {said && <p role="alert"><b>{said}</b></p>}
    </div>
  );
}

/** The estate agent of a house on the short list: who an email about it goes to. Typed in, never looked up. */
export function AgentCard({ h, reload }: { h: Opened; reload: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const save = async () => {
    setBusy(true); setSaid("");
    const r = await api("POST", `houses/${h.id}/agent`, { name: name.trim() || undefined, email: email.trim() });
    setBusy(false);
    if (r.ok) { setName(""); setEmail(""); } else setSaid(r.status === 422 ? "That email address does not look right." : why(r.body.reason));
    await reload();
  };
  return (
    <div className="inset stack">
      <h3>Estate agent</h3>
      {h.agent
        ? <p>{h.agent.name ? `${h.agent.name}, ` : ""}{h.agent.email} <span className="small">({h.agent.source === "import" ? "came with your list" : "typed in"})</span></p>
        : <p>Not given yet. Type the agent&apos;s email address from the listing: we never look one up or guess one.</p>}
      <div className="fields-grid">
        <label>Their name, if you know it<input placeholder="Their name" value={name} onChange={(e) => setName(e.target.value.slice(0, 120))} /></label>
        <label>Their email address<input type="email" placeholder="name@agent.co.uk" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
      </div>
      <div className="actions"><button type="button" className="btn" disabled={busy || !email.trim()} onClick={save}>Save</button></div>
      {said && <p role="alert"><b>{said}</b></p>}
    </div>
  );
}

// ---- letters prepared together ----

interface BatchResult { yes: number; posted: number; approvedNotSent: number; waiting: number; waitingFor: Record<string, number>; refused: number; refusedFor: Record<string, number>; note: string | null }
const letters = (n: number) => plural(n, "letter");

/** What one press of the yes did, in plain words. */
function outcome(r: BatchResult): string[] {
  const lines = [`Your yes was recorded on ${letters(r.yes)}.`];
  if (r.posted > 0) lines.push(`${cap(letters(r.posted))} ${r.posted === 1 ? "was" : "were"} posted.`);
  if (r.note) lines.push(r.note);
  for (const [reason, n] of Object.entries(r.waitingFor)) lines.push(`${cap(letters(n))} ${n === 1 ? "waits" : "wait"} with your yes: ${reason === "cap_exceeded" ? "today's limit for letters has been reached. Press the button again tomorrow, and those still within a day of being prepared will go" : why(reason)}`);
  for (const [reason, n] of Object.entries(r.refusedFor)) lines.push(`${cap(letters(n))} could not be approved: ${why(reason)}`);
  return lines;
}

/** Letters prepared together, as the client must see them before saying yes: how many, the first three exactly as they would be printed, and the wording. */
export function BatchPanel({ batch, role, open, changed, close }: { batch: Batch; role: Role; open: (id: string) => void; changed: (b: Batch) => void; close: () => void }) {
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
    <article className="glass sheet" id="card" aria-live="polite">
      <div className="sheethead">
        <div style={{ minWidth: 0 }}>
          <h2>{batch.count > 0 ? `${cap(letters(batch.count))} to The Owner, ready for your yes.` : `${cap(letters(batch.prepared))} prepared.`}</h2>
          {standing && <p className="small" style={{ marginTop: 6 }}>{cap(standing)}.</p>}
        </div>
        <div className="actions"><span className="pill q">Letters prepared together</span><button type="button" className="linkbtn" onClick={close}>Close</button></div>
      </div>
      {batch.prepared < batch.asked && <p className="small">{batch.stopped ? `Preparing stopped after ${letters(batch.prepared)}: ${why(batch.stopped)}` : `You asked for ${count(batch.asked)}. ${cap(letters(batch.prepared))} matched.`}</p>}
      {said.length > 0 && <div className="inset stack" role="status">{said.map((line) => <p key={line}><b>{line}</b></p>)}</div>}
      {batch.count > 0 && (
        <>
          {dry && <p className="small"><b>Dry run.</b> Nothing will be posted. If you say yes, your yes is recorded on each letter and that is all.</p>}
          {!batch.template.privacySupplied && <p className="small">The privacy wording has not been supplied. These letters carry a placeholder in its place and cannot be posted for real until the wording is agreed.</p>}
          <div>
            <h3>{batch.first.length === 1 ? "The letter, exactly as it would be printed" : `The first ${batch.first.length}, exactly as they would be printed`}</h3>
            {batch.first.map((l) => (
              <div key={l.id} style={{ marginTop: 12 }}>
                <pre className="msg">{`${l.recipient.join("\n")}\n\n${l.body}`}</pre>
                <p className="small" style={{ marginTop: 8 }}><a href={`/api/house/v1/property/letters/${l.id}/pdf`} target="_blank" rel="noreferrer">See it as it would be printed</a> · <button type="button" className="linkbtn" style={{ fontSize: "inherit" }} onClick={() => open(l.propertyId)}>Open this house</button></p>
              </div>
            ))}
            {batch.template.smallPrint && <p className="small" style={{ marginTop: 12 }}>At the foot of every letter: {batch.template.smallPrint}</p>}
            {batch.count > batch.first.length && <p className="small" style={{ marginTop: 8 }}>The other {count(batch.count - batch.first.length)} are the same letter, each to The Owner at its own house&apos;s address. Each can be read on its own house.</p>}
          </div>
          <div>
            <h3>The wording they were all made from</h3>
            <pre className="msg">{batch.template.body}</pre>
            <p className="small" style={{ marginTop: 12 }}>Added to every letter and not yours to change here:</p>
            <pre className="msg">{batch.template.closing.trim()}</pre>
          </div>
          <div className="actions">
            {role === "client" && <button type="button" className="btn primary" disabled={busy} onClick={() => decide("send")}>{dry ? `Yes to these ${letters(batch.count)}` : `Yes, post these ${letters(batch.count)}`}</button>}
            {role === "client" && <button type="button" className="btn" disabled={busy} onClick={() => decide("dont_send")}>Don&apos;t post these</button>}
          </div>
          <p className="small">{role === "client" ? "One yes covers every letter here, and is recorded against each one. No more go in a day than your daily limit for letters; the rest wait." : "Only the client can say yes to these."}</p>
        </>
      )}
    </article>
  );
}
