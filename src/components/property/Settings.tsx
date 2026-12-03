"use client";

/* The client's own settings, as the first part of the Settings tab: what may go without asking, for which houses and
   after how long a wait; their limits; which emails they are sent; who must never be contacted; and stopping everything.

   Nothing here decides anything. Whether a switch can be turned on is the runner's to say: this shows the
   runner's checklist, asks, and shows the answer. An offer has no switch, here or anywhere. */

import { useCallback, useEffect, useState } from "react";
import { call, plural, Seg } from "./common";

type Kind = "enquire" | "viewing" | "letter";
interface Condition { key: string; ok: boolean; text: string }
interface Values {
  auto: Record<Kind, { on: boolean }>;
  rules: { minProfitRating: number | null; areas: string[] };
  waitMinutes: number;
  limits: { agentEmailsPerDay: number | null; lettersPerDay: number | null; moneyPencePerMonth: number | null };
  notify: { newHouses: boolean; waiting: boolean; waitingHours: number; autoSends: boolean; weekly: boolean };
}
interface View { settings: Values; conditions: Record<Kind, Condition[]>; always: { email: string[]; letter: string[] }; mode: string; stopped: boolean; scheduled: number }
interface Suppressed { kind: string; value: string; reason: string; at: string }

const NAME: Record<Kind, string> = { enquire: "Enquiries to estate agents", viewing: "Viewing requests to estate agents", letter: "Letters to owners" };
const KIND_WORD: Record<string, string> = { email: "Email address", domain: "A firm's whole domain", postal_address: "Postal address" };

/** What the runner said, in plain words. */
function explain(status: number, reason: string | undefined): string {
  if (status === 403) return "Only the client can change these settings.";
  if (reason === "everything_is_stopped") return "Everything is stopped at the moment, so nothing can be turned on.";
  if (reason?.startsWith("cannot_turn_on:")) return "It cannot be turned on yet. Every line beside it must say Yes.";
  if (reason?.startsWith("turn_it_off_first:")) return "Sending without asking depends on this. Turn that off first.";
  if (status === 422) return "That is not a valid setting. Check what you typed.";
  return "It could not be saved just now. Try again.";
}

const ON_OFF = [["on", "On"], ["off", "Off"]] as const;
function OnOff({ on, disabled, set, label }: { on: boolean; disabled: boolean; set: (on: boolean) => void; label: string }) {
  return <Seg items={ON_OFF} value={on ? "on" : "off"} label={label} disabled={disabled} onChange={(v) => { if ((v === "on") !== on) set(v === "on"); }} />;
}

export function SettingsPanels({ role }: { role: "client" | "owner" }) {
  const canEdit = role === "client";
  const [view, setView] = useState<View | null>(null);
  const [list, setList] = useState<Suppressed[]>([]);
  const [problem, setProblem] = useState("");
  const [said, setSaid] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  // What is typed and not saved yet.
  const [rating, setRating] = useState("");
  const [areas, setAreas] = useState("");
  const [wait, setWait] = useState("");
  const [emails, setEmails] = useState("");
  const [letters, setLetters] = useState("");
  const [money, setMoney] = useState("");
  const [hours, setHours] = useState("");
  const [stop, setStop] = useState({ kind: "email", value: "", reason: "" });

  const show = useCallback((v: View) => {
    setView(v);
    const s = v.settings;
    setRating(s.rules.minProfitRating === null ? "" : String(s.rules.minProfitRating));
    setAreas(s.rules.areas.join(", "));
    setWait(String(s.waitMinutes));
    setEmails(s.limits.agentEmailsPerDay === null ? "" : String(s.limits.agentEmailsPerDay));
    setLetters(s.limits.lettersPerDay === null ? "" : String(s.limits.lettersPerDay));
    setMoney(s.limits.moneyPencePerMonth === null ? "" : String(s.limits.moneyPencePerMonth / 100));
    setHours(String(s.notify.waitingHours));
  }, []);
  const fetchAll = useCallback(async () => ({ v: await call<View>("GET", "property/settings"), l: await call<{ suppressions: Suppressed[] }>("GET", "property/suppressions") }), []);
  useEffect(() => {
    let live = true;
    void fetchAll().then(({ v, l }) => {
      if (!live) return;
      if (v.ok) show(v.body); else setProblem(v.status === 401 ? "You are signed out. Sign in again." : "Your settings could not be loaded just now.");
      if (l.ok) setList(l.body.suppressions);
    });
    return () => { live = false; };
  }, [fetchAll, show]);

  /** Send one change, and say beside the part of the page it came from what happened. */
  const save = async (where: string, patch: unknown, done = "Saved.") => {
    setBusy(true); setSaid({});
    const r = await call<View>("POST", "property/settings", patch);
    setBusy(false);
    if (r.ok) show(r.body);
    setSaid({ [where]: r.ok ? done : explain(r.status, r.body.reason) });
  };
  const whole = (text: string): number | null | undefined => (text.trim() === "" ? null : /^\d+$/.test(text.trim()) ? Number(text.trim()) : undefined);
  const saveRules = () => {
    const w = whole(wait);
    if (w === undefined || w === null) return setSaid({ rules: "Type the wait as a whole number of minutes." });
    return save("rules", { rules: { minProfitRating: rating === "" ? null : Number(rating), areas: areas.split(/[,\s]+/).map((a) => a.trim()).filter(Boolean) }, waitMinutes: w });
  };
  const saveLimits = () => {
    const [e, l] = [whole(emails), whole(letters)];
    const pounds = money.trim() === "" ? null : /^\d+(\.\d{1,2})?$/.test(money.trim().replace(/^£/, "")) ? Math.round(Number(money.trim().replace(/^£/, "")) * 100) : undefined;
    if (e === undefined || l === undefined || pounds === undefined) return setSaid({ limits: "Type each limit as a number, or leave it empty for none." });
    return save("limits", { limits: { agentEmailsPerDay: e, lettersPerDay: l, moneyPencePerMonth: pounds } });
  };
  const stopAll = async (on: boolean) => {
    setBusy(true); setSaid({});
    const r = await call<unknown>("POST", "kill-switch", { on });
    const again = await call<View>("GET", "property/settings");
    setBusy(false);
    if (again.ok) show(again.body);
    setSaid({ stop: r.ok ? (on ? "Everything is stopped. Nothing will be sent or posted." : "Started again. Nothing that was stopped will go by itself.") : r.status === 403 ? "Only we can start things again." : "That could not be done just now. Try again." });
  };
  const addStop = async () => {
    setBusy(true); setSaid({});
    const r = await call<{ added: boolean }>("POST", "property/suppressions", stop);
    const l = await call<{ suppressions: Suppressed[] }>("GET", "property/suppressions");
    setBusy(false);
    if (l.ok) setList(l.body.suppressions);
    if (r.ok) setStop({ kind: stop.kind, value: "", reason: "" });
    setSaid({ dnc: r.ok ? (r.body.added ? "Added. Nothing will be sent or posted to it." : "It was already on the list.") : r.status === 422 ? "Check the address, and say why: both are needed." : "It could not be added just now. Try again." });
  };
  const note = (where: string) => said[where] && <p role="status"><b>{said[where]}</b></p>;
  const s = view?.settings;

  const auto = (kind: Kind) => {
    if (!view || !s) return null;
    const on = s.auto[kind].on;
    const ready = view.conditions[kind].every((c) => c.ok);
    return (
      <div className="inset stack">
        <div className="sheethead" style={{ alignItems: "center" }}>
          <div style={{ minWidth: 0 }}><b>{NAME[kind]}</b><p className="small" style={{ marginTop: 2 }}>{on ? "On. Each one waits, then goes without asking you." : ready ? "Can be turned on: every line below says Yes." : "Cannot be turned on yet. Every line must say Yes."}</p></div>
          <OnOff on={on} label={NAME[kind]} disabled={busy || !canEdit || (!on && (!ready || view.stopped))} set={(next) => save(kind, { auto: { [kind]: next } }, next ? "Turned on. Nothing that is already in your room will be sent by this: only houses added from now on." : "Turned off. Anything that was waiting to go now needs your yes.")} />
        </div>
        <table className="key" style={{ marginTop: 0 }}><tbody>{view.conditions[kind].map((c) => <tr key={c.key}><td>{c.text}</td><td>{c.ok ? "Yes" : "No"}</td></tr>)}</tbody></table>
        {note(kind)}
      </div>
    );
  };

  if (problem) return <article className="glass sheet mid"><p role="alert">{problem}</p></article>;
  if (!view || !s) return <article className="glass sheet mid"><p className="small">Loading your settings…</p></article>;
  const NOTICES = [["newHouses", "New houses have been added", "One email each time a list is loaded."], ["waiting", "Something has waited for your yes", `After it has waited ${plural(s.notify.waitingHours, "hour")}.`],
    ["autoSends", "What was sent without asking", "Once a day, if anything was."], ["weekly", "Your Friday summary is ready", "Fridays at 8am."]] as const;
  return (
    <section className="mid" style={{ display: "grid", gap: 18 }}>
      {!canEdit && <p className="small" style={{ padding: "0 6px" }}>Only the client can change these. You can read them, and you can stop everything.</p>}
      <article className="glass setup">
        <div><h2 className="sub">Sending without asking</h2><p className="small" style={{ marginTop: 6 }}>When one of these is on, a new house that matches what you set below is drafted and sent after a wait, with no yes from you. Each one is listed in your room and you can stop it during the wait.{view.scheduled > 0 ? ` ${view.scheduled} ${view.scheduled === 1 ? "is" : "are"} waiting to go now.` : ""}</p></div>
        {auto("enquire")}
        {auto("viewing")}
        <div className="inset"><div className="sheethead" style={{ alignItems: "center" }}><div><b>Offers</b><p className="small" style={{ marginTop: 2 }}>Never sent without your yes. There is no switch for this.</p></div><span className="pill q">Always asks you</span></div></div>
        {auto("letter")}
        <p className="small">And for each one, always: {view.always.email.map((line) => line.charAt(0).toLowerCase() + line.slice(1)).join("; ")}.</p>
      </article>

      <article className="glass setup">
        <div><h2 className="sub">Which houses, and the wait</h2><p className="small" style={{ marginTop: 6 }}>Between 5 minutes and a day. Turning sending on never sends anything that was drafted before you turned it on.</p></div>
        <div className="fields-grid">
          <label>Profit rating of at least
            <select value={rating} disabled={!canEdit} onChange={(e) => setRating(e.target.value)}><option value="">Not set</option>{[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n} of 5</option>)}</select>
          </label>
          <label>Only in these postcode areas (empty means any)<input placeholder="First half of a postcode, with commas" value={areas} readOnly={!canEdit} onChange={(e) => setAreas(e.target.value.slice(0, 400))} /></label>
          <label>Wait before sending, in minutes, so you can stop it<input inputMode="numeric" value={wait} readOnly={!canEdit} onChange={(e) => setWait(e.target.value.slice(0, 5))} /></label>
        </div>
        {canEdit && <div className="actions"><button type="button" className="btn primary" disabled={busy} onClick={saveRules}>Save</button></div>}
        {note("rules")}
      </article>

      <article className="glass setup">
        <div><h2 className="sub">Your limits</h2><p className="small" style={{ marginTop: 6 }}>These hold back what goes without asking. What you send by hand has its own daily limit, which we set.</p></div>
        <div className="fields-grid">
          <label>Emails to agents, a day<input placeholder="Not set" inputMode="numeric" value={emails} readOnly={!canEdit} onChange={(e) => setEmails(e.target.value.slice(0, 4))} /></label>
          <label>Letters, a day<input placeholder="Not set" inputMode="numeric" value={letters} readOnly={!canEdit} onChange={(e) => setLetters(e.target.value.slice(0, 4))} /></label>
          <label>Money on titles and post, a month, in pounds<input placeholder="Not set" inputMode="decimal" value={money} readOnly={!canEdit} onChange={(e) => setMoney(e.target.value.slice(0, 9))} /></label>
        </div>
        {canEdit && <div className="actions"><button type="button" className="btn primary" disabled={busy} onClick={saveLimits}>Save</button></div>}
        {note("limits")}
      </article>

      <article className="glass setup">
        <div><h2 className="sub">Emails we send you</h2><p className="small" style={{ marginTop: 6 }}>To the address you sign in with. A count and a link only: never an address or a figure.</p></div>
        {NOTICES.map(([key, title, line]) => (
          <div className="sheethead" style={{ alignItems: "center" }} key={key}><div style={{ minWidth: 0 }}><b>{title}</b><p className="small" style={{ marginTop: 2 }}>{line}</p></div><OnOff on={s.notify[key]} label={title} disabled={busy || !canEdit} set={(next) => save("notify", { notify: { [key]: next } })} /></div>
        ))}
        {canEdit && (
          <div className="actions" style={{ alignItems: "flex-end" }}>
            <label style={{ maxWidth: 260 }}>Tell me after it has waited this many hours<input inputMode="numeric" value={hours} onChange={(e) => setHours(e.target.value.slice(0, 2))} /></label>
            <button type="button" className="btn" disabled={busy || whole(hours) == null} onClick={() => save("notify", { notify: { waitingHours: whole(hours) } })}>Save</button>
          </div>
        )}
        {note("notify")}
      </article>

      <article className="glass setup">
        <div><h2 className="sub">Never contact</h2><p className="small" style={{ marginTop: 6 }}>Nothing is ever sent or posted to an address on this list. Once added it stays: there is no taking one off.</p></div>
        {list.length === 0 ? <p className="small">Nothing is on the list.</p> : <ul className="reasons" style={{ marginTop: 0 }}>{list.map((x) => <li key={`${x.kind}-${x.value}`}>{x.value} <span className="small">({(KIND_WORD[x.kind] ?? x.kind).toLowerCase()}: {x.reason})</span></li>)}</ul>}
        <div className="fields-grid">
          <label>Add one<select value={stop.kind} onChange={(e) => setStop({ ...stop, kind: e.target.value })}>{Object.entries(KIND_WORD).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <label>The address<input placeholder={stop.kind === "email" ? "name@agent.co.uk" : stop.kind === "domain" ? "agent.co.uk" : "The address, with its postcode"} value={stop.value} onChange={(e) => setStop({ ...stop, value: e.target.value.slice(0, 600) })} /></label>
          <label>Why<input placeholder="For example: they asked not to be contacted" value={stop.reason} onChange={(e) => setStop({ ...stop, reason: e.target.value.slice(0, 500) })} /></label>
        </div>
        <div className="actions"><button type="button" className="btn" disabled={busy || !stop.value.trim() || !stop.reason.trim()} onClick={addStop}>Add to the list</button></div>
        {note("dnc")}
      </article>

      <article className="glass setup">
        <div>
          <h2 className="sub">Stop everything</h2>
          {view.stopped
            ? <p style={{ marginTop: 6 }}><b>Everything is stopped.</b> Nothing is being sent or posted, by hand or without asking. {canEdit ? "Only we can start things again: tell us when you want that." : "Nothing that was stopped will go by itself when you start things again."}</p>
            : <p className="small" style={{ marginTop: 6 }}>Stops every email and letter at once, whatever is switched on above. You or we can press it. Only we can start things again.</p>}
        </div>
        {(!view.stopped || !canEdit) && (
          <div className="actions">
            {!view.stopped && <button type="button" className="btn" disabled={busy} onClick={() => stopAll(true)}>Stop everything now</button>}
            {view.stopped && !canEdit && <button type="button" className="btn" disabled={busy} onClick={() => stopAll(false)}>Start again</button>}
          </div>
        )}
        {note("stop")}
      </article>
    </section>
  );
}
