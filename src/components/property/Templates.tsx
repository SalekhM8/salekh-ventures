"use client";

/* The client's own wording: the three emails to estate agents, the letter to an owner, and the line that says how
   to reach them. Built to the static design white-house/design/property/09-templates.html.

   What can be typed is a template with named placeholders, shown as chips that put one in. What cannot be changed
   is shown locked beside it: a letter's closing and its privacy block are added by code and are not part of the
   template. Every rule is checked by the runner on save and again when a draft is built; this page only shows
   what the runner said. Saving a template never changes a draft that already exists. */

import { useCallback, useEffect, useRef, useState } from "react";

type Kind = "enquire" | "viewing" | "offer" | "letter" | "contact";
interface Template { kind: Kind; version: number; isDefault: boolean; subject: string | null; body: string; placeholders: string[]; locked: { name: string; text: string }[]; problems: string[]; changedAt: string | null; changedBy: string | null }
interface Preview { preview: { subject: string | null; body: string; privacy?: string } | null; problems: string[]; note: string }

const NAME: Record<Kind, string> = { enquire: "Enquiry", viewing: "Viewing request", offer: "Offer", letter: "Letter to an owner", contact: "How to reach you" };
const HELP: Record<Kind, string> = {
  enquire: "The first email to an estate agent about a house that is on the market.",
  viewing: "Asking an estate agent for a viewing.",
  offer: "An offer to an estate agent. You type the figure on each offer; it is never in the template.",
  letter: "The letter to the owner of a house that is not on the market. By post only.",
  contact: "One line saying how to reach you. It is put under your name at the end of a letter, and wherever a template uses the client_contact placeholder.",
};
const CHIP: Record<string, string> = { address: "the house's address", asking_price: "the asking price", offer_figure: "your offer", client_name: "your name", client_contact: "how to reach you", agent_name: "the agent's name", listing_link: "the listing's link", owner_name: "the owner's name" };
const LOCKED: Record<string, string> = { closing: "The closing: who the letter is from", privacy: "The privacy block at the foot of the letter", rule: "A rule every offer keeps" };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<{ ok: boolean; status: number; body: T & { reason?: string } }> {
  try {
    const res = await fetch(`/api/house/v1/property/templates${path}`, { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
    return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as T & { reason?: string } };
  } catch {
    return { ok: false, status: 0, body: {} as T & { reason?: string } };
  }
}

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
  return (
    <div className="card" style={{ marginTop: 12 }}>
      <div className="head" style={{ alignItems: "center" }}>
        <p className="label">{NAME[t.kind]}</p>
        <span className="state idle">{t.isDefault ? "The default wording" : `Your wording, version ${t.version}`}</span>
      </div>
      <p className="small" style={{ marginTop: 6 }}>{HELP[t.kind]}</p>
      {email && (
        <>
          <label className="flabel" htmlFor={`ts-${t.kind}`}>Subject</label>
          <input id={`ts-${t.kind}`} className="field" value={subject} readOnly={!canEdit} onChange={(e) => { setSubject(e.target.value.slice(0, 200)); setPreview(null); }} />
        </>
      )}
      <label className="flabel" htmlFor={`tb-${t.kind}`}>{t.kind === "contact" ? "Your contact line" : "The words"}</label>
      {t.kind === "contact"
        ? <input id={`tb-${t.kind}`} className="field" placeholder="For example: Telephone 07000 000000" value={body} readOnly={!canEdit} onChange={(e) => { setBody(e.target.value.slice(0, 200)); setPreview(null); }} />
        : <textarea id={`tb-${t.kind}`} ref={area} className="field" rows={Math.min(30, Math.max(8, body.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 60)), 1)))} value={body} readOnly={!canEdit} onChange={(e) => { setBody(e.target.value.slice(0, 4000)); setPreview(null); }} />}
      {t.placeholders.length > 0 && canEdit && (
        <>
          <p className="flabel">Put one of these in. Each is filled from the house when a draft is made.</p>
          <div className="row">{t.placeholders.map((p) => <button key={p} type="button" className="chip" onClick={() => insert(p)}>{CHIP[p] ?? p}</button>)}</div>
        </>
      )}
      {t.locked.map((l) => (
        <div key={l.name} className="locked">
          <p className="state idle">Locked · {LOCKED[l.name] ?? l.name}</p>
          <p style={{ whiteSpace: "pre-wrap", marginTop: 4 }}>{l.text}</p>
          <p className="small" style={{ marginTop: 6 }}>{l.name === "rule" ? "A template that leaves this out cannot be saved." : "Added to every letter after your words. It cannot be edited or taken out here."}</p>
        </div>
      ))}
      {problems.length > 0 && <div className="panel" style={{ marginTop: 12 }}><p className="state failed">It cannot be saved as it is</p><ul className="bul">{problems.map((p) => <li key={p}>{cap(p)}.</li>)}</ul></div>}
      <div className="row" style={{ marginTop: 14 }}>
        {canEdit && <button type="button" className="pill k" disabled={busy || !dirty} onClick={() => save(false)}>Save</button>}
        <button type="button" className="pill" disabled={busy} onClick={show}>Preview</button>
        {canEdit && <button type="button" className="pill" disabled={busy || (t.isDefault && !dirty)} onClick={() => save(true)}>Put back the default</button>}
        {canEdit && ["enquire", "viewing", "letter"].includes(t.kind) && <button type="button" className="pill" disabled={busy || dirty || t.problems.length > 0} onClick={confirm}>Confirm it as it stands</button>}
      </div>
      {canEdit && ["enquire", "viewing", "letter"].includes(t.kind) && <p className="small" style={{ marginTop: 10 }}>Confirming says the wording is right as it is. It is needed before anything made from it may go without asking you (see Settings).</p>}
      {said && <p role="status" className="state" style={{ marginTop: 10 }}>{said}</p>}
      {!canEdit && <p className="small" style={{ marginTop: 10 }}>Only the client can change the wording.</p>}
      {t.changedAt && <p className="small" style={{ marginTop: 10 }}>Last changed by {t.changedBy ?? "someone"} on {new Date(t.changedAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}. <button type="button" className="link" onClick={showHistory}>{history ? "Hide earlier versions" : "Earlier versions"}</button></p>}
      {history && <ul className="bul">{history.map((h) => <li key={h.version}>Version {h.version}: {h.change === "reset" ? "put back to the default" : h.change === "confirmed" ? "confirmed as it stood" : "changed"} by {h.by ?? "someone"} on {new Date(h.at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}</li>)}</ul>}
      {preview?.preview && (
        <div className="note" style={{ marginTop: 14 }}>
          <p className="label">Preview</p>
          <p className="small" style={{ marginTop: 4 }}>{preview.note}</p>
          {preview.preview.subject && <p style={{ marginTop: 10, fontWeight: 600 }}>{preview.preview.subject}</p>}
          <p style={{ marginTop: 8, whiteSpace: "pre-wrap" }}>{preview.preview.body}</p>
          {preview.preview.privacy && <p className="small" style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid var(--blush)", whiteSpace: "pre-wrap" }}>{preview.preview.privacy}</p>}
        </div>
      )}
    </div>
  );
}

export function Templates({ role, who }: { role: "client" | "owner"; who: string }) {
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [problem, setProblem] = useState("");
  const [kind, setKind] = useState<Kind>("enquire");
  // The same line the room shows in its header: whether anything can be sent at all.
  const [mode, setMode] = useState<string | null>(null);
  const fetchAll = useCallback(() => call<{ templates: Template[] }>("GET", ""), []);
  const apply = useCallback((r: Awaited<ReturnType<typeof fetchAll>>) => { if (r.ok) setTemplates(r.body.templates); else setProblem(r.status === 401 ? "You are signed out. Sign in again." : "Your templates could not be loaded just now."); }, []);
  useEffect(() => {
    let live = true;
    void fetchAll().then((r) => { if (live) apply(r); });
    void fetch("/api/house/v1/property/houses", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((j: { mode?: string } | null) => { if (live && j?.mode) setMode(j.mode); }).catch(() => undefined);
    return () => { live = false; };
  }, [apply, fetchAll]);
  const current = templates?.find((t) => t.kind === kind) ?? null;
  return (
    <div className="prop">
      <header className="bar"><div className="brand">The White House<span>Property</span></div><div className="who"><span className="name">{who}</span>{mode && <span className={`state ${mode === "dry_run" ? "waiting" : "done"}`}>{mode === "dry_run" ? "Dry run: nothing is sent" : "Sending is on"}</span>}</div></header>
      <main className="wrap narrow">
        <a className="link" href="/house/property">All houses</a>
        <h1 style={{ marginTop: 12 }}>Your wording.</h1>
        <p className="lede">What a new email or letter starts with. You still read and change each one before you say yes. Changing a template never changes something already drafted.</p>
        {problem && <p role="alert" className="lede">{problem}</p>}
        {templates && (
          <>
            <div className="filters">{templates.map((t) => <button key={t.kind} type="button" className={`pill s${t.kind === kind ? " k" : ""}`} onClick={() => setKind(t.kind)}>{NAME[t.kind]}</button>)}</div>
            {current && <Editor key={`${current.kind}-${current.version}`} t={current} canEdit={role === "client"} saved={(next) => setTemplates(templates.map((t) => (t.kind === next.kind ? next : t)))} />}
          </>
        )}
      </main>
    </div>
  );
}
