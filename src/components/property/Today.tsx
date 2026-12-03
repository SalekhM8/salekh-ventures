"use client";

/* The Today tab: what is waiting for the client. Letters prepared together and waiting for one yes; single letters
   and emails to agents waiting for theirs; the viewings coming up; anything the client should know about sending
   (dry run, everything stopped, things due to go without asking); and the newest weekly summary, with the earlier
   weeks beside it. Built only from what the runner already gives. */

import { useEffect, useState } from "react";
import { api, cap, count, dayOf, Head, HOW, kindOf, plural, viewingTime, type BatchLine, type ComingUp, type InboxList, type Pipeline, type PipelineHouse, type Tab } from "./common";
import { Week } from "./Summary";

interface SettingsView { mode: string; stopped: boolean; scheduled: number }
const ITEM: Record<string, string> = { enquire: "Enquiry", viewing: "Viewing request", offer: "Offer" };
const SHOWN = 8;

/** What waits for a yes on one house, in a word or two. */
function waitingFor(h: PipelineHouse): string {
  const item = h.items.find((i) => i.status === "waiting_for_you") ?? h.items.find((i) => i.status === "scheduled");
  if (!item) return "Waiting";
  const what = item.type === "letter" ? "Letter" : (ITEM[item.kind ?? ""] ?? "Email");
  return item.status === "scheduled" ? `${what}, goes without asking` : what;
}

export function Today({ comingUp, dryRun, openHouse, openBatch, openTalk, goTo }: { comingUp: ComingUp; dryRun: boolean; openHouse: (id: string) => void; openBatch: (id: string) => void; openTalk: (id: string) => void; goTo: (tab: Tab) => void }) {
  const [inbox, setInbox] = useState<InboxList | null>(null);
  const [pipeline, setPipeline] = useState<Pipeline | null>(null);
  const [batches, setBatches] = useState<BatchLine[]>([]);
  const [settings, setSettings] = useState<SettingsView | null>(null);
  useEffect(() => {
    let live = true;
    void api<Pipeline>("GET", "pipeline").then((r) => { if (live && r.ok) setPipeline(r.body); });
    void api<{ batches: BatchLine[] }>("GET", "letter-batches").then((r) => { if (live && r.ok) setBatches(r.body.batches); });
    void api<SettingsView>("GET", "settings").then((r) => { if (live && r.ok) setSettings(r.body); });
    void api<InboxList>("GET", "inbox").then((r) => { if (live && r.ok) setInbox(r.body); });
    return () => { live = false; };
  }, []);
  const of = (stage: string) => pipeline?.stages.find((s) => s.stage === stage);
  const together = batches.filter((b) => b.count > 0);
  const inBatch = new Set(together.map((b) => b.id));
  // A letter that waits with others for one yes is shown with them, not again by itself.
  const singles = (of("waiting")?.houses ?? []).filter((h) => h.items.some((i) => (i.status === "waiting_for_you" || i.status === "scheduled") && !(i.batchId && inBatch.has(i.batchId))));
  const waiting = of("waiting")?.count ?? 0;
  const asking = (inbox?.conversations ?? []).filter((c) => c.needsReply);
  const replies = inbox?.needsReply ?? 0;
  const things = together.length + singles.length + asking.length;
  const stat = (n: number, label: string) => <div className="glass stat"><b>{count(n)}</b><span>{label}</span></div>;
  return (
    <>
      <Head title="Today">
        {!pipeline ? "Loading what is waiting for you…" : `${waiting === 0 ? "Nothing is waiting for your yes." : `${cap(plural(waiting, "house"))} ${waiting === 1 ? "has" : "have"} something waiting for your yes.`} ${replies === 0 ? "" : `${cap(plural(replies, "conversation"))} ${replies === 1 ? "needs" : "need"} your reply. `}${comingUp.total === 0 ? "No viewing is booked." : `${cap(plural(comingUp.total, "viewing"))} ${comingUp.total === 1 ? "is" : "are"} coming up.`}`}
      </Head>
      <section style={{ display: "grid", gap: 18 }}>
        <div className="stats">
          {stat(waiting, "waiting for your yes")}
          {stat(comingUp.total, comingUp.total === 1 ? "viewing coming up" : "viewings coming up")}
          {stat(replies, replies === 1 ? "needs your reply" : "need your reply")}
          {stat(of("viewed")?.count ?? 0, "viewed")}
        </div>

        {settings?.stopped && (
          <article className="glass need">
            <div className="sheethead"><h2>Everything is stopped.</h2><span className="pill b">Stopped</span></div>
            <p>Nothing is being sent or posted, by hand or without asking. Only we can start things again: tell us when you want that.</p>
          </article>
        )}
        {dryRun && (
          <article className="glass need">
            <div className="sheethead"><h2>Dry run</h2><span className="pill q">Nothing is sent</span></div>
            <p>Nothing is sent or posted from here yet. When you say yes to an email or a letter, your yes is recorded and that is all.</p>
          </article>
        )}
        {settings && settings.scheduled > 0 && (
          <article className="glass need">
            <div className="sheethead"><h2>{cap(plural(settings.scheduled, "thing"))} will go without asking</h2><span className="pill w">As you set</span></div>
            <p>Each one waits first, so you can stop it. They are with the houses waiting for your yes, below.</p>
          </article>
        )}

        <div style={{ display: "grid", gap: 12 }}>
          <h3 style={{ padding: "0 6px" }}>Waiting for you</h3>
          {asking.slice(0, SHOWN).map((c) => (
            <article key={c.id} className="glass need">
              <div className="sheethead"><h2>{c.address}, {c.postcode}</h2><span className="pill b">Needs your reply</span></div>
              <div className="actions"><button type="button" className="btn primary" onClick={() => openTalk(c.id)}>Read and reply</button><span className="small">{c.last.from === "agent" ? "The agent" : "The owner"} came back on {dayOf(c.at)}</span></div>
            </article>
          ))}
          {together.map((b) => (
            <article key={b.id} className="glass need">
              <div className="sheethead"><h2>{cap(plural(b.count, "letter"))} to The Owner</h2><span className="pill w">Prepared together</span></div>
              <p className="small">Prepared on {dayOf(b.createdAt)}. You read the first three and the wording, then one yes covers them all.</p>
              <div className="actions"><button type="button" className="btn primary" onClick={() => openBatch(b.id)}>Read them</button></div>
            </article>
          ))}
          {singles.slice(0, SHOWN).map((h) => (
            <article key={h.id} className="glass need">
              <div className="sheethead"><h2>{h.address}, {h.postcode}</h2><span className="pill w">{waitingFor(h)}</span></div>
              <div className="actions"><button type="button" className="btn primary" onClick={() => openHouse(h.id)}>Read it</button><span className="small">{kindOf(h.market, h.priceKind)[1]}</span></div>
            </article>
          ))}
          {singles.length > SHOWN && <p className="small" style={{ padding: "0 6px" }}>And {count(singles.length - SHOWN)} more. <button type="button" className="linkbtn" style={{ fontSize: "inherit" }} onClick={() => goTo("pipeline")}>See them all in Pipeline</button></p>}
          {pipeline && things === 0 && <article className="glass need"><p className="small">Nothing is waiting for you.</p></article>}
        </div>

        {comingUp.viewings.length > 0 && (
          <article className="glass sheet" style={{ gap: 10 }}>
            <h3>Viewings coming up</h3>
            <table style={{ marginTop: 0 }}><tbody>
              {comingUp.viewings.slice(0, 5).map((v) => (
                <tr key={v.id}>
                  <td>{viewingTime(v.at)}<div className="small">{HOW[v.how] ?? v.how}</div></td>
                  <td style={{ whiteSpace: "normal" }}><button type="button" className="linkbtn" style={{ textAlign: "right" }} onClick={() => openHouse(v.propertyId)}>{v.address}, {v.postcode}</button></td>
                </tr>
              ))}
            </tbody></table>
            {comingUp.total > 5 && <p className="small">And {count(comingUp.total - 5)} more.</p>}
          </article>
        )}

        <Week />
      </section>
    </>
  );
}
