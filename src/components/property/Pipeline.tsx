"use client";

/* The Pipeline tab: every house the client has done something about, grouped by where it stands. In the style of the
   Pipeline view of the original demo page: a row of figures, then one panel for each place a house can stand, with
   its houses inside. Pressing a house opens its sheet in Leads. Read from the runner's own answer; nothing is done here. */

import { useEffect, useState } from "react";
import { api, cap, count, dayOf, Head, kindOf, plural, type Pipeline as View, type PipelineHouse, type Stage } from "./common";

const NAME: Record<Stage, string> = {
  waiting: "Waiting for your yes", interested: "Interested", draft: "Drafted, not ready to go", letter_approved: "Letter approved or posted",
  email_approved: "Enquiry or viewing request approved or sent", replied: "Replied", viewing_booked: "Viewing booked", viewed: "Viewed", passed: "Passed",
};
const ITEM: Record<string, string> = { enquire: "Enquiry", viewing: "Viewing request", offer: "Offer" };
const what = (i: PipelineHouse["items"][number]) => (i.type === "letter" ? "Letter" : (ITEM[i.kind ?? ""] ?? "Email"));
const short = (iso: string) => { const d = new Date(iso); return `${d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })}, ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`; };

/** The pill on a house's row: what puts it where it stands. */
function pill(stage: Stage, h: PipelineHouse): [string, string] {
  const has = (...statuses: string[]) => h.items.find((i) => statuses.includes(i.status));
  if (stage === "waiting") { const i = has("waiting_for_you") ?? has("scheduled"); return ["w", i ? (i.status === "scheduled" ? `${what(i)}, goes without asking` : what(i)) : "Waiting"]; }
  if (stage === "draft") { const i = has("failed") ?? has("draft"); return i?.status === "failed" ? ["b", `${what(i)}, failed to go`] : ["q", i ? `${what(i)}, draft` : "Draft"]; }
  if (stage === "letter_approved") return has("sent") ? ["g", "Posted"] : has("sending") ? ["w", "Being posted"] : ["q", "Approved, not posted"];
  if (stage === "email_approved") { const i = [...h.items].reverse().find((x) => x.type === "email" && ["sent", "sending", "approved", "approved_not_sent"].includes(x.status)); return i?.status === "sent" ? ["g", `${what(i)} sent`] : ["q", `${i ? what(i) : "Email"}, approved`]; }
  if (stage === "replied") return h.needsReply ? ["b", "Needs your reply"] : ["q", "Replied"];
  if (stage === "viewing_booked") { const v = h.viewings.find((x) => x.status === "booked"); return ["w", v ? short(v.at) : "Booked"]; }
  if (stage === "viewed") { const v = [...h.viewings].reverse().find((x) => x.status === "done"); return ["g", v ? `Viewed ${dayOf(v.at)}` : "Viewed"]; }
  const [tone, label] = kindOf(h.market, h.priceKind);
  return [stage === "passed" ? "q" : tone, label];
}

export function Pipeline({ openHouse }: { openHouse: (id: string) => void }) {
  const [view, setView] = useState<View | null>(null);
  const [problem, setProblem] = useState(false);
  useEffect(() => {
    let live = true;
    void api<View>("GET", "pipeline").then((r) => { if (!live) return; if (r.ok) setView(r.body); else setProblem(true); });
    return () => { live = false; };
  }, []);
  const n = (stage: Stage) => view?.stages.find((s) => s.stage === stage)?.count ?? 0;
  const total = view ? view.stages.reduce((sum, s) => sum + s.count, 0) : 0;
  const stat = (figure: number, label: string) => <div className="glass stat"><b>{count(figure)}</b><span>{label}</span></div>;
  const stages = view ? view.stages.filter((s) => s.count > 0) : [];
  return (
    <>
      <Head title="Pipeline">
        {problem ? "Your pipeline could not be loaded just now. Try again in a moment." : !view ? "Loading your houses…"
          : total === 0 ? "You have not acted on a house yet." : `${cap(plural(total, "house"))} you have acted on. ${n("waiting") === 0 ? "None is waiting for your yes." : `${cap(count(n("waiting")))} ${n("waiting") === 1 ? "is" : "are"} waiting for your yes.`}`}
      </Head>
      <section style={{ display: "grid", gap: 14 }}>
        <div className="stats">
          {stat(n("waiting"), "waiting for your yes")}
          {stat(n("letter_approved") + n("email_approved"), "approved or sent")}
          {stat(n("replied"), "replied")}
          {stat(n("viewing_booked"), n("viewing_booked") === 1 ? "viewing booked" : "viewings booked")}
        </div>
        <div style={{ display: "grid", gap: 12 }}>
          {view && total === 0 && <article className="glass need"><p className="small">Mark a house as interested, write about one or record a viewing, and it appears here.</p></article>}
          {stages.map((s) => (
            <details key={s.stage} className="glass stage" open={s.stage === "waiting" || s.count <= 5 || stages.length <= 3 || undefined}>
              <summary><h2>{NAME[s.stage]}</h2><span className="count">{count(s.count)}</span></summary>
              {s.houses.map((h) => {
                const [tone, label] = pill(s.stage, h);
                return (
                  <button key={h.id} type="button" className="deal" onClick={() => openHouse(h.id)}>
                    <span style={{ minWidth: 0 }}><span className="addr" style={{ display: "inline", whiteSpace: "normal" }}>{h.address}, {h.postcode}</span> <span className="small">· {dayOf(h.at)}</span></span>
                    <span className={`pill ${tone}`}>{label}</span>
                  </button>
                );
              })}
              {s.count > s.houses.length && <p className="small" style={{ padding: "4px 14px 12px" }}>The newest {count(s.houses.length)} of {count(s.count)}.</p>}
            </details>
          ))}
        </div>
      </section>
    </>
  );
}
