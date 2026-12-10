"use client";

/* The Property room: one page with a top bar and five tabs, in the look of the approved mock-up.

     Today      what is waiting for the client: letters and emails to say yes to, viewings coming up, the week's summary
     Leads      every house rated for them, best first, with the chosen house's sheet beside the list (the default)
     Inbox      one conversation for each house written about or heard back on, and the replies the client writes down
     Pipeline   the houses they have done something about, by where each stands
     Settings   what may go without asking, their limits, and their own wording for emails and letters

   Everything is read from, and done through, the site's own proxy (/api/house/...), which adds who is signed in on
   the server. Nothing here can send anything by itself: a yes is recorded by the runner, and in dry run that is all. */

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, Bar, count, Head, isId, place, Seg, type Answered, type InboxList, type LeadCounts, type Listing, type Role, type Tab } from "./common";
import { Desk } from "./Desk";
import { Unsold } from "./Unsold";
import { Inbox } from "./Inbox";
import { Leads } from "./Leads";
import { Pipeline } from "./Pipeline";
import { SettingsPanels } from "./Settings";
import { ROOM } from "./tabs";
import { Wording } from "./Templates";
import { Today } from "./Today";

const PARTS = [["settings", "Your settings"], ["wording", "Your wording"]] as const;
type Part = (typeof PARTS)[number][0];
const listOf = (names: string[]) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** The address says where the room is, so that a house, a batch of letters or a tab can be linked to. */
function address(t: Tab, h: string | null, b: string | null, talk: string | null = null) {
  const q = new URLSearchParams();
  if (t === "inbox") { q.set("tab", t); if (talk) q.set("house", talk); } else if (t !== "leads") q.set("tab", t); else if (b) q.set("batch", b); else if (h) q.set("house", h);
  const search = q.toString();
  window.history.replaceState(null, "", `/house/property${search ? `?${search}` : ""}`);
}

/**
 * `tag`: a small word beside the wordmark for a page that is not a client's room. In a room it is the client's area, when the owner has set one, and otherwise nothing.
 * `initialHouse`: a house or a lead to open straight away (from ?house= in the address), so one can be linked to.
 * `initialBatch`: letters prepared together, to be read (from ?batch=). `shortList`: open the list on the short list.
 * `ownerTools`: the owner's own panel, when it is the owner looking at a client's room.
 * `desk`: this is the owner's own desk. It has no client: the owner is the one who decides here, so the screens act for
 * them as they would for a client, and the room opens on the Desk tab (which no other room has).
 */
export function PropertyRoom({ role: signedInAs, desk = false, tag = null, initialTab = "leads", initialPart = "settings", initialHouse = null, initialBatch = null, shortList = false, ownerTools = null }: {
  role: Role; desk?: boolean; tag?: string | null; initialTab?: Tab; initialPart?: Part; initialHouse?: string | null; initialBatch?: string | null; shortList?: boolean; ownerTools?: ReactNode;
}) {
  const role: Role = desk ? "client" : signedInAs;
  const [tab, setTab] = useState<Tab>(initialTab === "inbox" ? "inbox" : desk && (initialTab === "desk" || initialTab === "unsold") ? initialTab : isId(initialHouse) || isId(initialBatch) ? "leads" : initialTab);
  // A house linked to on the Desk (?tab=desk&house=): it opens there, not on its full sheet.
  const deskHouse = desk && initialTab === "desk" && isId(initialHouse) ? initialHouse : null;
  const [part, setPart] = useState<Part>(initialPart);
  const [house, setHouse] = useState<string | null>(initialTab !== "inbox" && initialTab !== "desk" && isId(initialHouse) ? initialHouse : null);
  // The house whose conversation is open in the Inbox, and how many conversations need a reply (for the tab's own label).
  const [talk, setTalk] = useState<string | null>(initialTab === "inbox" && isId(initialHouse) ? initialHouse : null);
  const [asking, setAsking] = useState(0);
  // How many houses a letter could be prepared for now. null: not counted yet (the list's own figure stands in).
  const [letters, setLetters] = useState<number | null>(null);
  const [batchId, setBatchId] = useState<string | null>(isId(initialBatch) ? initialBatch : null);
  const [listing, setListing] = useState<Listing | null>(null);
  const [counts, setCounts] = useState<LeadCounts | null>(null);
  const [problem, setProblem] = useState("");
  const [turn, setTurn] = useState(0);
  const fetchList = useCallback(() => api<Listing>("GET", "houses"), []);
  // A runner from before there were leads answers 404 here: the room then has its short list and nothing else.
  const fetchCounts = useCallback(() => api<{ counts: LeadCounts }>("GET", "leads/counts"), []);
  const apply = useCallback((list: Answered<Listing>, leads: Answered<{ counts: LeadCounts }>) => {
    if (list.ok) { setListing(list.body); setProblem(""); }
    else setProblem(list.status === 401 ? "You are signed out. Sign in again." : list.status === 404 ? "There is no Property room here." : "Your houses could not be loaded just now. Try again in a moment.");
    setCounts(leads.ok ? leads.body.counts : { total: 0, offList: 0, markets: { on: 0, off: 0 }, cells: [], next: [], councils: [], version: null });
  }, []);
  useEffect(() => {
    let live = true;
    void Promise.all([fetchList(), fetchCounts()]).then(([list, leads]) => { if (live) apply(list, leads); });
    void api<InboxList>("GET", "inbox").then((r) => { if (live && r.ok) setAsking(r.body.needsReply); });
    void api<{ total: number }>("GET", "leads?ready=letter&next=Send%20a%20letter&per=1").then((r) => { if (live && r.ok) setLetters(r.body.total); });
    return () => { live = false; };
  }, [apply, fetchList, fetchCounts, turn]);

  const go = (t: Tab) => { setTab(t); address(t, house, batchId, talk); window.scrollTo({ top: 0 }); };
  const openTalk = useCallback((id: string | null, byHand: boolean) => {
    setTalk(id);
    if (byHand) { setTab("inbox"); address("inbox", null, null, id); }
  }, []);
  const openHouse = useCallback((id: string | null, byHand: boolean) => {
    setHouse(id);
    if (byHand) { setBatchId(null); setTab("leads"); address("leads", id, null); }
  }, []);
  const openBatch = useCallback((id: string | null) => { setBatchId(id); if (id) setTab("leads"); address("leads", id ? null : house, id); }, [house]);
  const changed = useCallback(() => setTurn((t) => t + 1), []);

  const dryRun = listing?.mode !== "live";
  const houses = listing?.houses ?? [];
  const leads = counts ? counts.total + counts.offList : 0;
  const ready = letters ?? counts?.next.find((x) => x.next === "Send a letter")?.n ?? 0;
  const places = counts ? counts.councils.map((c) => place(c.council)) : [];
  const tabs: readonly (readonly [Tab, string])[] = desk ? [["desk", "Desk"], ["unsold", "Unsold"], ["leads", "Leads"], ["pipeline", "Pipeline"], ["settings", "Settings"]]
    : [["today", "Today"], ["leads", "Leads"], ["inbox", asking > 0 ? `Inbox ${count(asking)}` : "Inbox"], ["pipeline", "Pipeline"], ["settings", "Settings"]];
  const loaded = counts?.version ? new Date(counts.version.at).toLocaleDateString("en-GB", { day: "numeric", month: "long" }) : null;
  const lede = problem ? problem
    : !listing || !counts ? "Loading your houses…"
    : leads > 0 ? `${count(counts.total)} ${counts.total === 1 ? "house" : "houses"} rated for you${places.length > 0 && places.length <= 4 ? ` in ${listOf(places)}` : ""}. ${count(counts.markets.on)} ${counts.markets.on === 1 ? "is" : "are"} for sale now, and ${count(ready)} ${ready === 1 ? "is" : "are"} ready for a letter.`
    : houses.length > 0 ? `${count(houses.length)} ${houses.length === 1 ? "house that works" : "houses that work"} on your numbers, each with a full costed sheet.`
    : "No houses have been added to your room yet.";

  return (
    <div className={ROOM}>
      <div className="wrap">
        <Bar tag={listing?.area ?? tag}><Seg tabs items={tabs} value={tab} onChange={go} label="Views" /></Bar>
        {ownerTools}
        {desk && <Desk active={tab === "desk"} turn={turn} changed={changed} openFull={(id) => openHouse(id, true)} loaded={loaded} initial={deskHouse} />}
        {desk && tab === "unsold" && <Unsold turn={turn} changed={changed} openFull={(id) => openHouse(id, true)} />}
        {tab === "leads" && <Head title="Leads">{lede}</Head>}
        {listing && !problem && (
          <Leads role={role} counts={counts} houses={houses} ratingsNote={listing.ratingsNote ?? null} dryRun={dryRun} active={tab === "leads"} turn={turn}
            house={house} openHouse={openHouse} batchId={batchId} openBatch={openBatch} changed={changed} startOnShortList={shortList} openTalk={(id) => openTalk(id, true)} />
        )}
        {tab === "today" && <Today comingUp={listing?.comingUp ?? { total: 0, viewings: [] }} dryRun={listing ? dryRun : false} openHouse={(id) => openHouse(id, true)} openBatch={openBatch} openTalk={(id) => openTalk(id, true)} goTo={go} />}
        {tab === "inbox" && <Inbox role={role} talk={talk} openTalk={openTalk} openHouse={(id) => openHouse(id, true)} changed={changed} />}
        {tab === "pipeline" && <Pipeline openHouse={(id) => openHouse(id, true)} />}
        {tab === "settings" && (
          <>
            <Head title="Settings">{listing ? (dryRun ? "Dry run: nothing is sent or posted from here yet." : "Everything that sends is off until you turn it on.") : null}</Head>
            <div style={{ display: "grid", justifyItems: "center" }}><Seg items={PARTS} value={part} onChange={setPart} label="Which settings" /></div>
            {part === "settings" ? <SettingsPanels role={role} /> : <Wording role={role} />}
          </>
        )}
      </div>
    </div>
  );
}
