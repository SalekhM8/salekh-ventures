"use client";

/* The client's own wording, as the second part of the Settings tab: the three emails to estate agents, the letter to
   an owner, and the line that says how to reach them.

   What can be typed is a template with named placeholders, each put in by pressing its name. What cannot be changed
   is shown beside it: a letter's closing and its privacy block are added by code and are not part of the template.
   Every check is the runner's, on save and again when a draft is built; this only shows what the runner said.
   Saving a template never changes a draft that already exists. */

import { useCallback, useEffect, useRef, useState } from "react";
import { call as ask, Seg } from "./common";

type Kind = "enquire" | "viewing" | "offer" | "letter" | "contact";
interface Template { kind: Kind; version: number; isDefault: boolean; subject: string | null; body: string; placeholders: string[]; locked: { name: string; text: string }[]; problems: string[]; changedAt: string | null; changedBy: string | null }
interface Preview { preview: { subject: string | null; body: string; privacy?: string } | null; problems: string[]; note: string }

const NAME: Record<Kind, string> = { enquire: "Enquiry", viewing: "Viewing request", offer: "Offer", letter: "Letter to an owner", contact: "How to reach you" };
const HELP: Record<Kind, string> = {
  enquire: "The first email to an estate agent about a house that is on the market.",
  viewing: "Asking an estate agent for a viewing.",
  offer: "An offer to an estate agent. You type the figure on each offer; it is never in the wording.",
  letter: "The letter to the owner of a house that is not on the market. By post only.",
  contact: "One line saying how to reach you. It is put under your name at the end of a letter, and wherever your wording uses \"how to reach you\".",
};
const CHIP: Record<string, string> = { address: "the house's address", asking_price: "the asking price", offer_figure: "your offer", client_name: "your name", client_contact: "how to reach you", agent_name: "the agent's name", listing_link: "the listing's link", owner_name: "the owner's name" };
const LOCKED: Record<string, string> = { closing: "The closing: who the letter is from", privacy: "The privacy block at the foot of the letter", rule: "A rule every offer keeps" };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const TAB: Record<Kind, string> = { enquire: "Enquiry", viewing: "Viewing", offer: "Offer", letter: "Letter", contact: "Contact line" };
const call = <T,>(method: "GET" | "POST", path: string, body?: unknown) => ask<T>(method, `property/templates${path}`, body);

function Editor({ t, canEdit, saved }: { t: Template; canEdit: boolean; saved: (next: Template) => void }) {
  const [subject, setSubject] = useState(t.subject ?? "");
  const [body, setBody] = useState(t.body);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<string[]>(t.problems);
  const [said, setSaid] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const email = t.subject !== null;
  const dirty = body !== t.body || (email && subject !== (t.subject ?? ""));
  const words = () => (email ? { subject, body } : { body });
  /** Put a placeholder in where the cursor is. */
  const insert = (name: string) => {
    const el = area.current;
    const at = el ? el.selectionStart : body.length;
    const end = el ? el.selectionEnd : body.length;
    setBody(`${body.slice(0, at)}{{${name}}}${body.slice(end)}`);
    setPreview(null);
  };
  const save = async (reset: boolean) => {
    setBusy(true); setSaid(""); setProblems([]);
    const r = await call<{ template: Template }>("POST", `/${t.kind}${reset ? "/reset" : ""}`, reset ? {} : words());
    setBusy(false);
    if (r.ok) { saved(r.body.template); setSubject(r.body.template.subject ?? ""); setBody(r.body.template.body); setPreview(null); setSaid(reset ? "Put back to the default wording." : "Saved. New drafts will use it. Drafts already written keep their own words."); }
    else if (r.status === 422) setProblems((r.body.reason ?? "").split("; ").filter(Boolean));
    else setSaid(r.status === 403 ? "Only the client can change the wording." : "It could not be saved just now. Try again.");
  };
  /** "This is right as it stands": needed before anything made from it may go without a yes. */
  const confirm = async () => {
    setBusy(true); setSaid("");
    const r = await call<{ template: Template }>("POST", `/${t.kind}/confirm`);
    setBusy(false);
    if (r.ok) { saved(r.body.template); setSaid("Confirmed as it stands."); } else setSaid("It could not be confirmed just now. Try again.");
  };
  const [history, setHistory] = useState<{ version: number; change: string; by: string | null; at: string }[] | null>(null);
  const showHistory = async () => {
    if (history) return setHistory(null);
    const r = await call<{ history: { version: number; change: string; by: string | null; at: string }[] }>("GET", `/${t.kind}`);
    if (r.ok) setHistory(r.body.history);
  };
  const show = async () => {
    setBusy(true); setSaid("");
    const r = await call<Preview>("POST", `/${t.kind}/preview`, words());
    setBusy(false);
    if (r.ok) { setPreview(r.body); setProblems(r.body.problems); } else setSaid("It could not be previewed just now.");
  };
  const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
  return (
    <article className="glass setup">
      <div className="sheethead">
        <div style={{ minWidth: 0 }}><h2 className="sub">{NAME[t.kind]}</h2><p className="small" style={{ marginTop: 6 }}>{HELP[t.kind]}</p></div>
        <span className="pill q">{t.isDefault ? "The default wording" : `Your wording, version ${t.version}`}</span>
      </div>
      {email && <label>Subject<input value={subject} readOnly={!canEdit} onChange={(e) => { setSubject(e.target.value.slice(0, 200)); setPreview(null); }} /></label>}
      <label>{t.kind === "contact" ? "Your contact line" : "The words"}
        {t.kind === "contact"
          ? <input placeholder="For example: Telephone 07000 000000" value={body} readOnly={!canEdit} onChange={(e) => { setBody(e.target.value.slice(0, 200)); setPreview(null); }} />
          : <textarea ref={area} rows={Math.min(30, Math.max(8, body.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 60)), 1)))} value={body} readOnly={!canEdit} onChange={(e) => { setBody(e.target.value.slice(0, 4000)); setPreview(null); }} />}
      </label>
      {t.placeholders.length > 0 && canEdit && (
        <div className="stack" style={{ gap: 8 }}>
          <p className="small">Put one of these in. Each is filled from the house when a draft is made.</p>
          <div className="actions" style={{ gap: "8px 16px" }}>{t.placeholders.map((p) => <button key={p} type="button" className="linkbtn" onClick={() => insert(p)}>{CHIP[p] ?? p}</button>)}</div>
        </div>
      )}
      {t.locked.map((l) => (
        <div key={l.name}>
          <h3>{LOCKED[l.name] ?? l.name}</h3>
          <pre className="msg">{l.text}</pre>
          <p className="small" style={{ marginTop: 8 }}>{l.name === "rule" ? "Wording that leaves this out cannot be saved." : "Added to every letter after your words. It cannot be edited or taken out here."}</p>
        </div>
      ))}
      {problems.length > 0 && <div><h3>It cannot be saved as it is</h3><ul className="reasons">{problems.map((p) => <li key={p}>{cap(p)}.</li>)}</ul></div>}
      <div className="actions">
        {canEdit && <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => save(false)}>Save</button>}
        <button type="button" className="btn" disabled={busy} onClick={show}>Preview</button>
        {canEdit && <button type="button" className="btn" disabled={busy || (t.isDefault && !dirty)} onClick={() => save(true)}>Put back the default</button>}
        {canEdit && ["enquire", "viewing", "letter"].includes(t.kind) && <button type="button" className="btn" disabled={busy || dirty || t.problems.length > 0} onClick={confirm}>Confirm it as it stands</button>}
      </div>
      {canEdit && ["enquire", "viewing", "letter"].includes(t.kind) && <p className="small">Confirming says the wording is right as it is. It is needed before anything made from it may go without asking you.</p>}
      {said && <p role="status"><b>{said}</b></p>}
      {!canEdit && <p className="small">Only the client can change the wording.</p>}
      {t.changedAt && <p className="small">Last changed on {day(t.changedAt)}. <button type="button" className="linkbtn" style={{ fontSize: "inherit" }} onClick={showHistory}>{history ? "Hide earlier versions" : "Earlier versions"}</button></p>}
      {history && <ul className="reasons" style={{ marginTop: 0 }}>{history.map((h) => <li key={h.version}>Version {h.version}: {h.change === "reset" ? "put back to the default" : h.change === "confirmed" ? "confirmed as it stood" : "changed"} on {day(h.at)}</li>)}</ul>}
      {preview?.preview && (
        <div>
          <h3>Preview</h3>
          <p className="small" style={{ marginTop: 6 }}>{preview.note}</p>
          <pre className="msg">{`${preview.preview.subject ? `${preview.preview.subject}\n\n` : ""}${preview.preview.body}`}</pre>
          {preview.preview.privacy && <p className="small" style={{ marginTop: 10, whiteSpace: "pre-wrap" }}>{preview.preview.privacy}</p>}
        </div>
      )}
    </article>
  );
}

export function Wording({ role }: { role: "client" | "owner" }) {
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [problem, setProblem] = useState("");
  const [kind, setKind] = useState<Kind>("enquire");
  const fetchAll = useCallback(() => call<{ templates: Template[] }>("GET", ""), []);
  useEffect(() => {
    let live = true;
    void fetchAll().then((r) => { if (!live) return; if (r.ok) setTemplates(r.body.templates); else setProblem(r.status === 401 ? "You are signed out. Sign in again." : "Your wording could not be loaded just now."); });
    return () => { live = false; };
  }, [fetchAll]);
  const current = templates?.find((t) => t.kind === kind) ?? null;
  return (
    <section className="mid" style={{ display: "grid", gap: 18 }}>
      <p className="small" style={{ padding: "0 6px" }}>What a new email or letter starts with. You still read and change each one before you say yes. Changing your wording never changes something already drafted.</p>
      {problem && <article className="glass sheet"><p role="alert">{problem}</p></article>}
      {!templates && !problem && <article className="glass sheet"><p className="small">Loading your wording…</p></article>}
      {templates && (
        <>
          <div className="filters"><Seg items={templates.map((t) => [t.kind, TAB[t.kind]] as const)} value={kind} onChange={setKind} label="Which wording" /></div>
          {current && <Editor key={`${current.kind}-${current.version}`} t={current} canEdit={role === "client"} saved={(next) => setTemplates(templates.map((t) => (t.kind === next.kind ? next : t)))} />}
        </>
      )}
    </section>
  );
}
