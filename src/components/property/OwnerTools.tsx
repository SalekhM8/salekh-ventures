"use client";

/* The owner's own panel above a client's Property room: move between tenants, see who has asked to sign in, and load
   a list of houses. In the room's own look. The client never sees it. */

import { useRef, useState } from "react";
import { switchHouseTenant } from "@/app/actions/houseSignIn";

export function OwnerTools({ here, home, tenants }: { here: string; home: string; tenants: string[] }) {
  const [said, setSaid] = useState("");
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState("");
  const [note, setNote] = useState("");
  const [area, setArea] = useState("");
  const saveArea = async (value: string | null) => {
    setBusy(true); setSaid("");
    const res = await fetch("/api/house/v1/property/area", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ area: value }) }).catch(() => null);
    setBusy(false);
    setSaid(res?.ok ? (value ? `The room now says "${value}" beside its name. Reload the page to see it.` : "The room now shows nothing beside its name. Reload the page to see it.") : "Not saved: give a few words, 40 characters at most.");
  };
  const file = useRef<HTMLInputElement>(null);
  const go = async (tenant: string) => {
    setBusy(true);
    const r = await switchHouseTenant(tenant);
    if (r.ok) window.location.href = tenant === home ? "/house" : "/house/property";
    else { setBusy(false); setSaid("You are not listed for that tenant."); }
  };
  const load = async () => {
    const chosen = file.current?.files?.[0];
    if (!chosen || !version.trim()) return setSaid("Choose the list file and give it a version, for example list_v1.");
    setBusy(true); setSaid("");
    try {
      // The list file is a plain list of houses. What the ratings mean, if typed here, travels beside it, not in it.
      const text = await chosen.text();
      const payload = note.trim() ? JSON.stringify({ version: version.trim(), houses: JSON.parse(text), ratings_note: note.trim() }) : text;
      const res = await fetch(`/api/house/v1/property/import?version=${encodeURIComponent(version.trim())}`, { method: "POST", headers: { "content-type": "application/json" }, body: payload });
      const body = (await res.json().catch(() => ({}))) as { imported?: { total: number; added: number; changed: number; unchanged: number }; reason?: string };
      setSaid(res.ok && body.imported ? `Loaded ${body.imported.total} houses: ${body.imported.added} new, ${body.imported.changed} changed, ${body.imported.unchanged} as they were. Reload the page to see them.` : `Not loaded: ${body.reason ?? "the list could not be read"}. Nothing was changed.`);
    } catch {
      setSaid("Not loaded: the runner could not be reached. Nothing was changed.");
    }
    setBusy(false);
  };
  return (
    <article className="glass need">
      <div className="sheethead" style={{ alignItems: "center" }}>
        <h3>Owner{here !== home ? `, viewing ${here}` : ""}</h3>
        <div className="actions">
          {here !== home && <button type="button" className="btn" disabled={busy} onClick={() => go(home)}>Back to my house</button>}
          {tenants.filter((t) => t !== here).map((t) => <button key={t} type="button" className="btn" disabled={busy} onClick={() => go(t)}>Open {t}</button>)}
          <a className="btn" href="/house/accounts">Sign-ups</a>
        </div>
      </div>
      {here === home ? <p className="small">{tenants.length ? "Choose a client's room to open." : "You are not listed for any client's tenant yet (HOUSE_MEMBERS)."}</p> : (
        <details>
          <summary>The area shown beside the room&apos;s name</summary>
          <div className="actions" style={{ marginTop: 14, alignItems: "flex-end" }}>
            <label style={{ flex: "1 1 220px", maxWidth: 320 }}>The client&apos;s area, in a few words<input placeholder="North West" value={area} onChange={(e) => setArea(e.target.value.slice(0, 40))} /></label>
            <button type="button" className="btn" disabled={busy || !area.trim()} onClick={() => saveArea(area.trim())}>Save</button>
            <button type="button" className="linkbtn" disabled={busy} onClick={() => saveArea(null)}>Show nothing</button>
          </div>
        </details>
      )}
      {here !== home && (
        <details>
          <summary>Load a list of houses into {here}</summary>
          <div className="stack" style={{ marginTop: 14 }}>
            <div className="fields-grid">
              <label>The list file<input ref={file} type="file" accept="application/json,.json" /></label>
              <label>Version<input placeholder="list_v1" value={version} onChange={(e) => setVersion(e.target.value.slice(0, 60))} /></label>
            </div>
            <label>What the ratings mean (optional, up to 1,200 characters; leave empty to keep what is there)
              <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value.replace(/\s*[\r\n]+\s*/g, " ").slice(0, 1200))} />
            </label>
            <div className="actions"><button type="button" className="btn primary" disabled={busy} onClick={load}>Load the list</button></div>
          </div>
        </details>
      )}
      {said && <p role="status"><b>{said}</b></p>}
    </article>
  );
}
