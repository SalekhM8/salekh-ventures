"use client";

/* The owner's own strip above a client's Property room: move between tenants, and load a list of houses.
   NOT IN THE SIGNED-OFF DESIGNS: a plain working strip in the same style, so the room can be run from day one.
   The client never sees it. */

import { useRef, useState } from "react";
import { switchHouseTenant } from "@/app/actions/houseSignIn";

export function OwnerTools({ here, home, tenants }: { here: string; home: string; tenants: string[] }) {
  const [said, setSaid] = useState("");
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState("");
  const [note, setNote] = useState("");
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
    <div className="wrap" style={{ paddingBottom: 0 }}>
      <div className="card">
        <p className="label">Owner</p>
        <div className="row" style={{ marginTop: 8, alignItems: "center" }}>
          {here !== home && <button type="button" className="pill s" disabled={busy} onClick={() => go(home)}>Back to my house</button>}
          {tenants.filter((t) => t !== here).map((t) => <button key={t} type="button" className="pill s" disabled={busy} onClick={() => go(t)}>Open {t}</button>)}
          <a className="pill s" href="/house/accounts">Sign-ups</a>
        </div>
        {here === home ? <p className="small" style={{ marginTop: 10 }}>{tenants.length ? "Choose a client's room to open." : "You are not listed for any client's tenant yet (HOUSE_MEMBERS)."}</p> : (
          <>
            <p className="flabel">Load a list of houses into {here}</p>
            <div className="row" style={{ alignItems: "center" }}>
              <input ref={file} type="file" accept="application/json,.json" aria-label="The list file" />
              <input className="field" style={{ maxWidth: 180 }} placeholder="list_v1" aria-label="Version" value={version} onChange={(e) => setVersion(e.target.value.slice(0, 60))} />
              <button type="button" className="pill s k" disabled={busy} onClick={load}>Load the list</button>
            </div>
            <textarea className="field" rows={3} style={{ marginTop: 8 }} placeholder="What the ratings mean (optional, up to 1,200 characters, no line breaks; leave empty to keep what is there)" aria-label="What the ratings mean" value={note} onChange={(e) => setNote(e.target.value.replace(/\s*[\r\n]+\s*/g, " ").slice(0, 1200))} />
          </>
        )}
        {said && <p role="status" className="state" style={{ marginTop: 10 }}>{said}</p>}
      </div>
    </div>
  );
}
