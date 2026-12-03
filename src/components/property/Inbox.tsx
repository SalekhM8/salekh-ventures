"use client";

/* The Inbox tab, in the layout of the original demo page's Inbox: the conversations on the left, the chosen one's
   thread on the right. One conversation for each house the client has written about or heard back on.

   A thread is, in the order it happened: each email to the agent and each letter (its words, and where it stands),
   each viewing written down, and each reply. The runner reads no mailbox and most owners ring, so a reply is
   written down here by the client: when it came, how, from whom, and what was said.

   Replying is the room's own flow and nothing else: an email to the agent or a letter is drafted, opened on the
   house's sheet, read, and given its yes there. Nothing is sent from here. */

import { useCallback, useEffect, useState } from "react";
import { api, cap, count, dayOf, Head, HOW_REPLY, kindOf, plural, viewingTime, why, type Answered, type Conversation, type Detail, type InboxList, type Reply, type Role } from "./common";

const ITEM: Record<string, string> = { enquire: "Enquiry", viewing: "Viewing request", offer: "Offer" };
const STATE: Record<string, string> = {
  draft: "Draft, not ready to go", scheduled: "Goes without asking", waiting_for_you: "Waiting for your yes", approved: "Approved, not gone yet", approved_not_sent: "Approved in dry run, not sent",
  sending: "Going", sent: "Sent", failed: "Failed to go",
};
const HOWS: [Reply["how"], string][] = [["phone", "By phone"], ["email", "By email"], ["post", "By post"], ["in_person", "In person"], ["text", "By text"]];
const FROM: Record<string, string> = { owner: "The owner", agent: "The agent" };
const LONG = 420;
/** "2026-12-03T14:30" for a date-and-time box, in the reader's own time. */
const local = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

/** The newest thing in a conversation, as one line for the list. */
function lastLine(c: Conversation): string {
  const l = c.last;
  if (l.type === "reply") return `${FROM[l.from ?? "owner"] ?? "They"} ${HOW_REPLY[l.how ?? ""] ?? ""}: ${l.text ?? ""}`;
  const what = l.type === "letter" ? "Letter" : (ITEM[l.kind ?? ""] ?? "Email");
  const state = STATE[l.status ?? ""] ?? "";
  return `You: ${what.toLowerCase()}. ${l.type === "letter" ? state.replace("Sent", "Posted").replace("not sent", "not posted") : state}`.trim();
}

type Line = { at: string; key: string } & (
  | { type: "ours"; by: string; body: string; state: string }
  | { type: "theirs"; reply: Reply }
  | { type: "event"; text: string });

/** Everything about one house in the order it happened. */
function thread(d: Detail): Line[] {
  const lines: Line[] = [];
  const shown = ["draft", "scheduled", "waiting_for_you", "approved", "approved_not_sent", "sending", "sent", "failed"];
  for (const m of d.messages.filter((x) => shown.includes(x.status))) {
    lines.push({ type: "ours", at: m.createdAt ?? "", key: `m-${m.id}`, by: `You · ${(ITEM[m.kind] ?? "Email").toLowerCase()} to the agent`, body: `${m.subject}\n\n${m.body}`, state: m.status === "sent" && m.sentAt ? `Sent ${dayOf(m.sentAt)}` : (STATE[m.status] ?? m.status) });
  }
  for (const l of d.letters.filter((x) => shown.includes(x.status))) {
    const state = (STATE[l.status] ?? l.status).replace("Sent", "Posted").replace("not sent", "not posted");
    lines.push({ type: "ours", at: l.createdAt ?? "", key: `l-${l.id}`, by: `You · letter${l.toTheOwner ? " to The Owner" : ""}`, body: l.body, state: l.status === "sent" && l.sentAt ? `Posted ${dayOf(l.sentAt)}` : state });
  }
  for (const v of d.house.viewings ?? []) {
    if (v.status === "cancelled") continue;
    lines.push({ type: "event", at: (v as { recordedAt?: string }).recordedAt ?? v.at, key: `v-${v.id}`, text: `${v.status === "done" ? "Viewed" : "Viewing booked for"} ${viewingTime(v.at)}` });
  }
  // A reply written down within the minute it came stands at the moment it was written down (it is dated to the minute).
  for (const r of d.replies ?? []) {
    const gap = Date.parse(r.recordedAt) - Date.parse(r.at);
    lines.push({ type: "theirs", at: gap >= 0 && gap < 60000 ? r.recordedAt : r.at, key: `r-${r.id}`, reply: r });
  }
  return lines.sort((a, b) => a.at.localeCompare(b.at));
}

function Ours({ by, at, body, state }: { by: string; at: string; body: string; state: string }) {
  const [all, setAll] = useState(false);
  const long = body.length > LONG;
  return (
    <>
      <div className="m us">
        <div className="by">{by} · {dayOf(at)}</div>
        <div className="body">{long && !all ? `${body.slice(0, LONG).trimEnd()}…` : body}</div>
        {long && <button type="button" className="more" onClick={() => setAll(!all)}>{all ? "Show less" : "Show all of it"}</button>}
      </div>
      <div className="evt">{state}</div>
    </>
  );
}

/**
 * `talk`: the house whose conversation is open (it may be one with nothing in it yet: a reply can be the first thing).
 * `openHouse`: its sheet, in Leads. `changed`: something was written that another tab may show.
 */
export function Inbox({ role, talk, openTalk, openHouse, changed }: { role: Role; talk: string | null; openTalk: (id: string | null, byHand: boolean) => void; openHouse: (id: string) => void; changed: () => void }) {
  const [list, setList] = useState<InboxList | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [problem, setProblem] = useState(false);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  // The reply being written down or put right. null: the form is closed.
  const [form, setForm] = useState<{ id: string | null; at: string; how: Reply["how"]; from: Reply["from"]; said: string } | null>(null);
  const fetchList = useCallback(() => api<InboxList>("GET", "inbox"), []);
  const fetchDetail = useCallback((id: string) => api<Detail>("GET", `houses/${id}`), []);
  useEffect(() => {
    let live = true;
    void fetchList().then((r) => { if (!live) return; if (r.ok) setList(r.body); else setProblem(true); });
    return () => { live = false; };
  }, [fetchList]);
  // Nothing chosen yet: the first conversation is opened.
  const first = list?.conversations[0]?.id ?? null;
  useEffect(() => {
    if (!talk && first) openTalk(first, false);
  }, [talk, first, openTalk]);
  useEffect(() => {
    if (!talk) return;
    let live = true;
    void fetchDetail(talk).then((r) => { if (live) setDetail(r.ok ? r.body : null); });
    return () => { live = false; };
  }, [talk, fetchDetail]);

  const reload = async () => {
    const [l, d] = await Promise.all([fetchList(), talk ? fetchDetail(talk) : Promise.resolve(null)]);
    if (l.ok) setList(l.body);
    if (d?.ok) setDetail(d.body);
    changed();
  };
  const act = async (work: () => Promise<Answered<unknown>>, fail?: string) => {
    setBusy(true); setSaid("");
    const r = await work();
    setBusy(false);
    if (!r.ok) setSaid(r.status === 422 && fail ? fail : r.body.reason === "not_yours" ? "Only the client, or whoever wrote it down, can change that reply." : why(r.body.reason));
    await reload();
    return r.ok;
  };
  const choose = (id: string) => {
    setForm(null); setSaid("");
    if (id !== talk) setDetail(null);
    openTalk(id, true);
    if (window.matchMedia("(max-width:820px)").matches) requestAnimationFrame(() => document.getElementById("talk")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };

  const d = detail && detail.house.id === talk ? detail : null;
  const h = d?.house ?? null;
  const lines = d ? thread(d) : [];
  const forSale = h?.market === "on";
  const openItem = d ? [...d.messages, ...d.letters].find((x) => ["draft", "scheduled", "waiting_for_you"].includes(x.status)) : undefined;
  const write = async (what: "enquire" | "viewing" | "letter") => {
    if (!h) return;
    const ok = await act(() => (what === "letter" ? api("POST", `houses/${h.id}/letters`, h.lead ? { toTheOwner: true } : {}) : api("POST", `houses/${h.id}/messages`, { kind: what })));
    if (ok) openHouse(h.id);
  };
  const save = async () => {
    if (!h || !form) return;
    const when = new Date(form.at);
    if (Number.isNaN(when.getTime())) return setSaid("Give the date and time it came.");
    const body = { at: when.toISOString(), how: form.how, from: form.from, said: form.said };
    if (await act(() => (form.id ? api("POST", `replies/${form.id}`, body) : api("POST", `houses/${h.id}/replies`, body)), "Check the date and what was said. A reply cannot be dated ahead of now, or more than a year ago.")) setForm(null);
  };
  const total = list?.total ?? 0;
  const asking = list?.needsReply ?? 0;
  const empty = list !== null && total === 0 && !talk;

  return (
    <>
      <Head title="Inbox">
        {problem ? "Your conversations could not be loaded just now. Try again in a moment." : !list ? "Loading your conversations…" : total === 0 ? null
          : `${cap(plural(total, "conversation"))}. ${asking === 0 ? "None needs your reply." : `${cap(count(asking))} ${asking === 1 ? "needs" : "need"} your reply.`}`}
      </Head>
      {empty ? (
        <section><div className="glass empty">No conversations yet. When you write to an agent or an owner, it appears here, and you can add the replies you get.</div></section>
      ) : list && (
        <section>
          <div className="glass inbox">
            <aside className="convs" role="list">
              {list.conversations.map((c) => (
                <button key={c.id} type="button" role="listitem" className={`cv${c.needsReply ? " unread" : ""}`} aria-current={c.id === talk} onClick={() => choose(c.id)}>
                  <span style={{ minWidth: 0 }}>
                    <span className="who">{c.address}, {c.postcode}</span>
                    <span className="snip">{lastLine(c)}</span>
                    {c.needsReply && <span className="pill b" style={{ marginTop: 6 }}>Needs your reply</span>}
                  </span>
                  <time>{dayOf(c.at)}</time>
                </button>
              ))}
              {list.total > list.conversations.length && <p className="small" style={{ padding: "8px 12px" }}>The newest {count(list.conversations.length)} of {count(list.total)}.</p>}
            </aside>
            <div className="conv" id="talk">
              {!h ? <div className="empty">{talk ? "Loading the conversation…" : "Choose a conversation."}</div> : (
                <>
                  <header className="convhead">
                    <div style={{ minWidth: 0 }}>
                      <h2>{h.address}, {h.postcode}</h2>
                      <p className="small" style={{ marginTop: 4 }}>{kindOf(h.market, h.lead?.price_kind ?? h.priceKind)[1]}{h.decision?.decision === "pass" ? " · passed" : ""}</p>
                    </div>
                    <div className="actions">
                      {d?.needsReply && <span className="pill b">Needs your reply</span>}
                      {d?.needsReply && <button type="button" className="linkbtn" disabled={busy} onClick={() => act(() => api("POST", `houses/${h.id}/dealt-with`, {}))}>Mark as dealt with</button>}
                      <button type="button" className="linkbtn" onClick={() => openHouse(h.id)}>Open the house</button>
                    </div>
                  </header>
                  <div className="msgs">
                    {lines.length === 0 && <div className="evt">Nothing written or heard back yet</div>}
                    {lines.map((l) => (l.type === "event" ? <div key={l.key} className="evt">{l.text}</div>
                      : l.type === "ours" ? <Ours key={l.key} by={l.by} at={l.at} body={l.body} state={l.state} />
                      : (
                        <div key={l.key} className="m owner">
                          <div className="by">{FROM[l.reply.from]} · {HOW_REPLY[l.reply.how]} · {dayOf(l.reply.at)}</div>
                          <div className="body">{l.reply.said}</div>
                          {l.reply.mayChange && (
                            <div className="actions" style={{ gap: 14 }}>
                              <button type="button" className="more" disabled={busy} onClick={() => { setSaid(""); setForm({ id: l.reply.id, at: local(new Date(l.reply.at)), how: l.reply.how, from: l.reply.from, said: l.reply.said }); }}>Correct it</button>
                              <button type="button" className="more" disabled={busy} onClick={() => act(() => api("POST", `replies/${l.reply.id}/remove`, {}))}>Take it away</button>
                            </div>
                          )}
                        </div>
                      )))}
                  </div>
                  <div className="composer">
                    {form ? (
                      <>
                        <div className="replyform">
                          <label>When it came<input type="datetime-local" value={form.at} onChange={(e) => setForm({ ...form, at: e.target.value })} /></label>
                          <label>How<select value={form.how} onChange={(e) => setForm({ ...form, how: e.target.value as Reply["how"] })}>{HOWS.map(([id, text]) => <option key={id} value={id}>{text}</option>)}</select></label>
                          <label>From<select value={form.from} onChange={(e) => setForm({ ...form, from: e.target.value as Reply["from"] })}><option value="owner">The owner</option><option value="agent">The estate agent</option></select></label>
                        </div>
                        <div className="field">
                          <textarea aria-label="What was said" placeholder="What was said, in your own words" rows={3} value={form.said} onChange={(e) => setForm({ ...form, said: e.target.value.slice(0, 2000) })} />
                          <button type="button" className="btn primary" disabled={busy || !form.said.trim() || !form.at} onClick={save}>{form.id ? "Save" : "Add"}</button>
                        </div>
                        <div className="draft"><button type="button" className="linkbtn" onClick={() => { setForm(null); setSaid(""); }}>Cancel</button><span className="small">A record for you. Nothing is sent to anyone.</span></div>
                      </>
                    ) : (
                      <div className="draft">
                        <button type="button" className="draftchip" disabled={busy} onClick={() => { setSaid(""); setForm({ id: null, at: local(new Date()), how: forSale ? "email" : "phone", from: forSale ? "agent" : "owner", said: "" }); }}>Add a reply you received</button>
                        {h.decision?.decision !== "pass" && (openItem ? <button type="button" className="draftchip" onClick={() => openHouse(h.id)}>Open the draft</button>
                          : forSale ? <><button type="button" className="draftchip" disabled={busy} onClick={() => write("enquire")}>Write to the agent</button><button type="button" className="draftchip" disabled={busy} onClick={() => write("viewing")}>Ask for a viewing</button></>
                          : <button type="button" className="draftchip" disabled={busy} onClick={() => write("letter")}>Write a letter</button>)}
                        {role === "client" ? <span className="small">Each opens a draft on the house. You read it and say yes there.</span> : <span className="small">Each opens a draft on the house. Only the client can say yes to it.</span>}
                      </div>
                    )}
                    {said && <p role="alert"><b>{said}</b></p>}
                  </div>
                </>
              )}
            </div>
          </div>
        </section>
      )}
    </>
  );
}
