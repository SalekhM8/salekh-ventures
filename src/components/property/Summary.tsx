"use client";

/* The weekly summary, as a panel of the Today tab: the newest one in full, and the earlier weeks to choose from.
   The words are the runner's own (written by plain code from the room's records, as a short piece of Markdown):
   this lays them out and changes nothing. It opens with the viewings, the number the room is measured by. */

import { useCallback, useEffect, useState } from "react";
import { call } from "./common";

interface Item { id: string; title: string; at: string }
interface Output { id: string; title: string; body: string; at: string }
interface Section { title: string; items: { text: string; sub: string[] }[] }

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
    // What it covers. How it was written is the runner's own aside and is left off the page.
    else if (!last) covers = line.replace(/\s*Written by plain code[^.]*\./, "");
  }
  return { covers, note, sections };
}

const short = (title: string) => title.replace(/^Weekly summary, w/, "W");

export function Week() {
  const [items, setItems] = useState<Item[] | null>(null);
  const [open, setOpen] = useState<Output | null>(null);
  const [problem, setProblem] = useState("");
  const read = useCallback(async (id: string) => {
    const r = await call<Output>("GET", `outputs/${id}`);
    if (r.ok) setOpen(r.body); else setProblem("That summary could not be opened just now.");
  }, []);
  const fetchList = useCallback(() => call<{ summaries: Item[] }>("GET", "property/summaries"), []);
  useEffect(() => {
    let live = true;
    void fetchList().then((r) => {
      if (!live) return;
      if (!r.ok) return setProblem("Your weekly summaries could not be loaded just now.");
      setItems(r.body.summaries);
      const first = r.body.summaries[0];
      if (first) void read(first.id);
    });
    return () => { live = false; };
  }, [fetchList, read]);
  const shown = open ? parse(open.body) : null;
  const bold = shown?.note ? /^\*\*(.+?)\*\*\s*(.*)$/.exec(shown.note) : null;
  return (
    <article className="glass sheet">
      <div className="sheethead">
        <div style={{ minWidth: 0 }}>
          <h3>Your week</h3>
          <h2 style={{ marginTop: 8 }}>{open ? short(open.title) : items && items.length === 0 ? "No summary yet" : "Weekly summary"}</h2>
          {shown?.covers && <p className="small" style={{ marginTop: 6 }}>{shown.covers}</p>}
        </div>
        {items && items.length > 1 && (
          <select aria-label="Earlier weeks" style={{ width: "auto", maxWidth: "100%" }} value={open?.id ?? ""} onChange={(e) => void read(e.target.value)}>
            {items.map((i) => <option key={i.id} value={i.id}>{short(i.title)}</option>)}
          </select>
        )}
      </div>
      {problem && <p role="alert" className="small">{problem}</p>}
      {items && items.length === 0 && <p className="small">The first one is written on Friday at 8am.</p>}
      {shown?.note && <p>{bold ? <><b>{bold[1]}</b> {bold[2]}</> : shown.note}</p>}
      {shown && shown.sections.length > 0 && (
        <div className="grid2">
          {shown.sections.map((s) => (
            <div key={s.title}>
              <h3>{s.title}</h3>
              <ul className="reasons">{s.items.map((i) => <li key={i.text}>{i.text}{i.sub.length > 0 && <ul className="reasons" style={{ marginTop: 6 }}>{i.sub.map((x) => <li key={x}>{x}</li>)}</ul>}</li>)}</ul>
            </div>
          ))}
        </div>
      )}
    </article>
  );
}
