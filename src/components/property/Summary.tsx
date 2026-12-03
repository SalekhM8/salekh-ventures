"use client";

/* The weekly summaries: the newest one in full, and the earlier ones to open. Built to the static design
   white-house/design/property/07-weekly-summary.html. The words are the runner's own (written by plain code from the
   room's records, as a short piece of Markdown): this page lays them out and changes nothing.

   The summary opens with the viewings (booked this week, in the last 30 days and in total, done, and what is coming
   up): the number the room is measured by. They are the first of its headed lists and are laid out like the rest.
   A summary written before viewings were recorded has no such part, and is shown as it always was.

   Once the room has leads the summary also has a "Leads" part (how many, new this week, and how many at each
   rating, as a list under each heading) and counts the letters prepared, approved and posted. They are headed lists
   like the rest, so nothing here needed to change to show them. */

import { useCallback, useEffect, useState } from "react";

interface Item { id: string; title: string; at: string }
interface Output { id: string; title: string; body: string; at: string }
interface Section { title: string; items: { text: string; sub: string[] }[] }

async function get<T>(path: string): Promise<{ ok: boolean; status: number; body: T }> {
  try {
    const res = await fetch(`/api/house/v1/${path}`, { cache: "no-store" });
    return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as T };
  } catch {
    return { ok: false, status: 0, body: {} as T };
  }
}

/** The summary's own shape: a title, a line saying what it covers, perhaps a note in bold, then headed lists. */
function parse(body: string): { covers: string; note: string | null; sections: Section[] } {
  const sections: Section[] = [];
  let covers = "";
  let note: string | null = null;
  for (const line of body.split("\n")) {
    const last = sections.at(-1);
    if (line.startsWith("# ") || !line.trim()) continue;
    if (line.startsWith("## ")) sections.push({ title: line.slice(3), items: [] });
    else if (line.startsWith("  - ") && last?.items.length) last.items.at(-1)?.sub.push(line.slice(4));
    else if (line.startsWith("- ") && last) last.items.push({ text: line.slice(2), sub: [] });
    else if (line.startsWith("**")) note = line;
    else if (!last) covers = line;
  }
  return { covers, note, sections };
}

const short = (title: string) => title.replace(/^Weekly summary, w/, "W");

export function Summary({ who }: { who: string }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [open, setOpen] = useState<Output | null>(null);
  const [problem, setProblem] = useState("");
  // The same line the room shows in its header: whether anything can be sent at all.
  const [mode, setMode] = useState<string | null>(null);
  const read = useCallback(async (id: string) => {
    const r = await get<Output>(`outputs/${id}`);
    if (r.ok) setOpen(r.body); else setProblem("That summary could not be opened just now.");
  }, []);
  const fetchList = useCallback(() => get<{ summaries: Item[] }>("property/summaries"), []);
  useEffect(() => {
    let live = true;
    void fetchList().then((r) => {
      if (!live) return;
      if (!r.ok) return setProblem(r.status === 401 ? "You are signed out. Sign in again." : "Your summaries could not be loaded just now.");
      setItems(r.body.summaries);
      const first = r.body.summaries[0];
      if (first) void read(first.id);
    });
    void get<{ mode?: string }>("property/settings").then((r) => { if (live && r.ok && r.body.mode) setMode(r.body.mode); });
    return () => { live = false; };
  }, [fetchList, read]);
  const shown = open ? parse(open.body) : null;
  const bold = shown?.note ? /^\*\*(.+?)\*\*\s*(.*)$/.exec(shown.note) : null;
  return (
    <div className="prop">
      <header className="bar"><div className="brand">The White House<span>Property</span></div><div className="who"><span className="name">{who}</span>{mode && <span className={`state ${mode === "dry_run" ? "waiting" : "done"}`}>{mode === "dry_run" ? "Dry run: nothing is sent" : "Sending is on"}</span>}</div></header>
      <main className="wrap">
        <a className="link" href="/house/property">All houses</a>
        {problem && <p role="alert" className="lede">{problem}</p>}
        {items && items.length === 0 && <><h1 style={{ marginTop: 12 }}>Your week.</h1><p className="lede">No summary has been written yet. The first one comes on Friday at 8am.</p></>}
        {items && items.length > 0 && (
          <div className="split" style={{ marginTop: 12 }}>
            <aside className="card side">
              <p className="label">Every Friday at 8am</p>
              <ul style={{ marginTop: 6 }}>{items.map((i) => <li key={i.id}>{open?.id === i.id ? <b>{short(i.title)}</b> : <button type="button" className="link" style={{ fontWeight: 400 }} onClick={() => read(i.id)}>{short(i.title)}</button>}</li>)}</ul>
            </aside>
            {open && shown && (
              <article className="card md" style={{ marginTop: 12 }}>
                <p className="label">Weekly summary</p>
                <h1 style={{ marginTop: 6, fontSize: 32 }}>{short(open.title)}</h1>
                {shown.covers && <p className="small" style={{ marginTop: 6 }}>{shown.covers}</p>}
                {shown.note && <p className="note" style={{ marginTop: 14 }}>{bold ? <><b>{bold[1]}</b> {bold[2]}</> : shown.note}</p>}
                {shown.sections.map((s) => (
                  <div key={s.title}>
                    <h2>{s.title}</h2>
                    <ul>{s.items.map((i) => <li key={i.text}>{i.text}{i.sub.length > 0 && <ul>{i.sub.map((x) => <li key={x}>{x}</li>)}</ul>}</li>)}</ul>
                  </div>
                ))}
              </article>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
