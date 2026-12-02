"use client";

/* The client's own settings: what may go without asking, for which houses and after how long a wait; their limits;
   which emails they are sent; who must never be contacted; and stopping everything.
   Built to the static design white-house/design/property/10-settings.html.

   Nothing here decides anything. Whether a switch can be turned on is the runner's to say: this page shows the
   runner's checklist, asks, and shows the answer. An offer has no switch, here or anywhere. */

import { useCallback, useEffect, useState } from "react";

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

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<{ ok: boolean; status: number; body: T & { reason?: string } }> {
  try {
    const res = await fetch(`/api/house/v1/${path}`, { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
    return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as T & { reason?: string } };
  } catch {
    return { ok: false, status: 0, body: {} as T & { reason?: string } };
  }
}

/** What the runner said, in plain words. */
function explain(status: number, reason: string | undefined): string {
  if (status === 403) return "Only the client can change these settings.";
  if (reason === "everything_is_stopped") return "Everything is stopped at the moment, so nothing can be turned on.";
  if (reason?.startsWith("cannot_turn_on:")) return "It cannot be turned on yet. Every line beside it must say Yes.";
  if (reason?.startsWith("turn_it_off_first:")) return "Sending without asking depends on this. Turn that off first.";
  if (status === 422) return "That is not a valid setting. Check what you typed.";
  return "It could not be saved just now. Try again.";
}

function OnOff({ on, disabled, set, label }: { on: boolean; disabled: boolean; set: (on: boolean) => void; label: string }) {
  return (
    <span className="onoff" role="group" aria-label={label}>
      <button type="button" className={on ? "sel" : undefined} aria-pressed={on} disabled={disabled} onClick={() => !on && set(true)}>On</button>
      <button type="button" className={on ? undefined : "sel"} aria-pressed={!on} disabled={disabled} onClick={() => on && set(false)}>Off</button>
    </span>
  );
}

const Tick = ({ c }: { c: Condition }) => <div className="tick"><b className={`state ${c.ok ? "done" : "failed"}`}>{c.ok ? "Yes" : "No"}</b><span>{c.text}</span></div>;

export function Settings({ role, who }: { role: "client" | "owner"; who: string }) {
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
  const note = (where: string) => said[where] && <p role="status" className="state" style={{ marginTop: 10 }}>{said[where]}</p>;
  const s = view?.settings;

  const auto = (kind: Kind) => {
    if (!view || !s) return null;
    const on = s.auto[kind].on;
    const ready = view.conditions[kind].every((c) => c.ok);
    return (
      <div className="switch">
        <div>
          <b>{NAME[kind]}</b>
          <p className="small" style={{ marginTop: 2 }}>{on ? "On. Each one waits, then goes without asking you." : ready ? "Can be turned on: every line below says Yes." : "Cannot be turned on yet. Every line must say Yes."}</p>
          {view.conditions[kind].map((c) => <Tick key={c.key} c={c} />)}
          {note(kind)}
        </div>
        <OnOff on={on} label={NAME[kind]} disabled={busy || !canEdit || (!on && (!ready || view.stopped))} set={(next) => save(kind, { auto: { [kind]: next } }, next ? "Turned on. Nothing that is already in your room will be sent by this: only houses added from now on." : "Turned off. Anything that was waiting to go now needs your yes.")} />
      </div>
    );
  };

  return (
    <div className="prop">
      <header className="bar"><div className="brand">The White House<span>Property</span></div><div className="who"><span className="name">{who}</span>{view && <span className={`state ${view.mode === "dry_run" ? "waiting" : "done"}`}>{view.mode === "dry_run" ? "Dry run: nothing is sent" : "Sending is on"}</span>}</div></header>
      <main className="wrap narrow">
        <a className="link" href="/house/property">All houses</a>
        <h1 style={{ marginTop: 12 }}>Settings.</h1>
        <p className="lede">What may go without asking you first, your own limits, and which emails we send you. Everything that sends is off until you turn it on.</p>
        {problem && <p role="alert" className="lede">{problem}</p>}
        {!canEdit && view && <p className="small" style={{ marginTop: 8 }}>Only the client can change these. You can read them, and you can stop everything.</p>}
        {view && s && (
          <>
            <div className="card" style={{ marginTop: 16 }}>
              <p className="label">Sending without asking</p>
              <p className="small" style={{ marginTop: 6 }}>When one of these is on, a new house that matches your rules is drafted and sent after a wait, with no yes from you. Each one is listed in your room and you can stop it during the wait.{view.scheduled > 0 ? ` ${view.scheduled} ${view.scheduled === 1 ? "is" : "are"} waiting to go now.` : ""}</p>
              {auto("enquire")}
              {auto("viewing")}
              <div className="switch"><div><b>Offers</b><p className="small" style={{ marginTop: 2 }}>Never sent without your yes. There is no switch for this.</p></div><span className="state idle" style={{ whiteSpace: "nowrap" }}>Always asks you</span></div>
              {auto("letter")}
              <p className="small" style={{ marginTop: 12 }}>And for each one, always: {view.always.email.map((line) => line.charAt(0).toLowerCase() + line.slice(1)).join("; ")}.</p>
            </div>

            <div className="card" style={{ marginTop: 12 }}>
              <p className="label">Which houses, and the wait</p>
              <div className="two" style={{ marginTop: 4, gap: 10 }}>
                <div>
                  <label className="flabel" htmlFor="st-rating">Profit rating of at least</label>
                  <select id="st-rating" className="field" value={rating} disabled={!canEdit} onChange={(e) => setRating(e.target.value)}>
                    <option value="">Not set</option>{[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n} of 5</option>)}
                  </select>
                </div>
                <div>
                  <label className="flabel" htmlFor="st-areas">Only in these postcode areas (empty means any)</label>
                  <input id="st-areas" className="field" placeholder="The first half of a postcode, with commas between" value={areas} readOnly={!canEdit} onChange={(e) => setAreas(e.target.value.slice(0, 400))} />
                </div>
              </div>
              <label className="flabel" htmlFor="st-wait">Wait before sending, in minutes, so you can stop it</label>
              <input id="st-wait" className="field" style={{ maxWidth: 220 }} inputMode="numeric" value={wait} readOnly={!canEdit} onChange={(e) => setWait(e.target.value.slice(0, 5))} />
              <p className="small" style={{ marginTop: 10 }}>Between 5 minutes and a day. Turning sending on never sends anything that was drafted before you turned it on.</p>
              {canEdit && <div className="row" style={{ marginTop: 14 }}><button type="button" className="pill k" disabled={busy} onClick={saveRules}>Save</button></div>}
              {note("rules")}
            </div>

            <div className="card" style={{ marginTop: 12 }}>
              <p className="label">Your limits</p>
              <div className="two" style={{ marginTop: 4, gap: 10 }}>
                <div><label className="flabel" htmlFor="st-emails">Emails to agents, a day</label><input id="st-emails" className="field" placeholder="Not set" inputMode="numeric" value={emails} readOnly={!canEdit} onChange={(e) => setEmails(e.target.value.slice(0, 4))} /></div>
                <div><label className="flabel" htmlFor="st-letters">Letters, a day</label><input id="st-letters" className="field" placeholder="Not set" inputMode="numeric" value={letters} readOnly={!canEdit} onChange={(e) => setLetters(e.target.value.slice(0, 4))} /></div>
              </div>
              <label className="flabel" htmlFor="st-money">Money on titles and post, a month, in pounds</label>
              <input id="st-money" className="field" style={{ maxWidth: 220 }} placeholder="Not set" inputMode="decimal" value={money} readOnly={!canEdit} onChange={(e) => setMoney(e.target.value.slice(0, 9))} />
              <p className="small" style={{ marginTop: 10 }}>These hold back what goes without asking. What you send by hand has its own daily limit, which we set.</p>
              {canEdit && <div className="row" style={{ marginTop: 14 }}><button type="button" className="pill k" disabled={busy} onClick={saveLimits}>Save</button></div>}
              {note("limits")}
            </div>

            <div className="card" style={{ marginTop: 12 }}>
              <p className="label">Emails we send you</p>
              <p className="small" style={{ marginTop: 6 }}>To the address you sign in with. A count and a link only: never an address or a figure.</p>
              {([["newHouses", "New houses have been added", "One email each time a list is loaded."], ["waiting", "Something has waited for your yes", `After it has waited ${s.notify.waitingHours} ${s.notify.waitingHours === 1 ? "hour" : "hours"}.`],
                ["autoSends", "What was sent without asking", "Once a day, if anything was."], ["weekly", "Your Friday summary is ready", "Fridays at 8am."]] as const).map(([key, title, line]) => (
                <div className="switch" key={key}><div><b>{title}</b><p className="small" style={{ marginTop: 2 }}>{line}</p></div><OnOff on={s.notify[key]} label={title} disabled={busy || !canEdit} set={(next) => save("notify", { notify: { [key]: next } })} /></div>
              ))}
              {canEdit && (
                <div className="row" style={{ marginTop: 12, alignItems: "center" }}>
                  <label className="small" htmlFor="st-hours">Tell me after it has waited this many hours</label>
                  <input id="st-hours" className="field" style={{ maxWidth: 90 }} inputMode="numeric" value={hours} onChange={(e) => setHours(e.target.value.slice(0, 2))} />
                  <button type="button" className="pill s" disabled={busy || whole(hours) == null} onClick={() => save("notify", { notify: { waitingHours: whole(hours) } })}>Save</button>
                </div>
              )}
              {note("notify")}
            </div>

            <div className="card" style={{ marginTop: 12 }}>
              <p className="label">Never contact</p>
              <p className="small" style={{ marginTop: 6 }}>Nothing is ever sent or posted to an address on this list. Once added it stays: there is no taking one off.</p>
              {list.length === 0 ? <p className="small" style={{ marginTop: 10 }}>Nothing is on the list.</p> : <ul className="bul">{list.map((x) => <li key={`${x.kind}-${x.value}`}>{x.value} <span className="small">({(KIND_WORD[x.kind] ?? x.kind).toLowerCase()}: {x.reason})</span></li>)}</ul>}
              <label className="flabel" htmlFor="st-dk">Add one</label>
              <div className="two" style={{ marginTop: 0, gap: 10 }}>
                <select id="st-dk" className="field" value={stop.kind} onChange={(e) => setStop({ ...stop, kind: e.target.value })}>{Object.entries(KIND_WORD).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
                <input className="field" aria-label="The address" placeholder={stop.kind === "email" ? "name@agent.co.uk" : stop.kind === "domain" ? "agent.co.uk" : "The address, with its postcode"} value={stop.value} onChange={(e) => setStop({ ...stop, value: e.target.value.slice(0, 600) })} />
              </div>
              <input className="field" style={{ marginTop: 10 }} aria-label="Why" placeholder="Why (for example: they asked not to be contacted)" value={stop.reason} onChange={(e) => setStop({ ...stop, reason: e.target.value.slice(0, 500) })} />
              <div className="row" style={{ marginTop: 14 }}><button type="button" className="pill" disabled={busy || !stop.value.trim() || !stop.reason.trim()} onClick={addStop}>Add to the list</button></div>
              {note("dnc")}
            </div>

            <div className="card" style={{ marginTop: 12 }}>
              <p className="label">Stop everything</p>
              {view.stopped
                ? <p style={{ marginTop: 6, fontSize: 14 }}><b>Everything is stopped.</b> Nothing is being sent or posted, by hand or without asking. {canEdit ? "Only we can start things again: tell us when you want that." : "Nothing that was stopped will go by itself when you start things again."}</p>
                : <p style={{ marginTop: 6, fontSize: 14 }}>Stops every email and letter at once, whatever is switched on above. You or we can press it. Only we can start things again.</p>}
              <div className="row" style={{ marginTop: 12 }}>
                {!view.stopped && <button type="button" className="pill" disabled={busy} onClick={() => stopAll(true)}>Stop everything now</button>}
                {view.stopped && !canEdit && <button type="button" className="pill" disabled={busy} onClick={() => stopAll(false)}>Start again</button>}
              </div>
              {note("stop")}
            </div>
          </>
        )}
      </main>
    </div>
  );
}
