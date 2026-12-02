import { createHash, randomUUID } from "node:crypto";
import { autoTitleAction } from "../control/action-types.js";
import { demoteRung, readKillSwitch, readRung, setStandingRung } from "../control/config.js";
import { lock, type Tx } from "../control/db.js";
import { getMember } from "../control/members.js";
import { tenantDay } from "../control/runs.js";
import { clientName, DEPARTMENT, hasPlaceholder, mayApprove, postalKey, propertyFloor, roomEvent, voidApproval, type Answer, type PropertyDeps, type PropertyMode, type Row } from "./common.js";
import { AUTO_LETTER_ACTION, blockedReason as letterBlocked, lintLetter, payloadOf as letterPayloadOf, renderLetter } from "./letters.js";
import { askingPrice, AUTO_AGENT_EMAIL_ACTION, autoPayloadOf, blockedReason as emailBlocked, lintAgentEmail } from "./messages.js";
import { privacyWording } from "./privacy.js";
import { AUTO_KINDS, matchesRules, merge, readSettings, settingsPatch, writeSettings, type AutoKind, type Settings } from "./settings.js";
import { templateForDraft } from "./template-store.js";
import { buildEmail, buildLetter } from "./templates.js";

/**
 * Sending without asking: the client's own standing instruction, per kind of message.
 *
 *   enquiries, viewing requests   may go without a yes only while ALL of these hold: the room is live with the
 *                                 client's mailbox connected; the client has saved or confirmed that template; the
 *                                 client has set a daily limit and said which houses. And for each one: the house
 *                                 arrived after the switch was turned on and matches the client's rules; the address
 *                                 came with the list or was typed by the client; there has been no other email of
 *                                 that kind for the house; the address is not suppressed and the house not passed
 *                                 on; the day's limit (the client's, and the gateway's cap) is not used up
 *   offers                        NEVER. There is no switch, the payload cannot carry one, the database refuses one
 *   letters                       only while ALL of these hold: the privacy wording has been supplied; the client
 *                                 has confirmed the letter template; a post provider and a title provider are
 *                                 connected and state their prices; the client has set a daily limit for letters and
 *                                 a monthly limit for money (titles and post together); and at least ten letters
 *                                 approved by hand have been posted, with none cancelled after its yes and no
 *                                 complaint about any
 *
 * How one goes: it is drafted from the template as `scheduled`, with a time to go at (the client's wait, 30 minutes
 * unless they change it). Until then it is shown in the room and the client can stop it, change it (it then needs a
 * yes like any other) or send it by hand. When its time comes every condition is checked again and it is put to the
 * gateway under an action type whose ceiling is rung 3; the gateway's own checks (kill switch, cap) come last.
 *
 * NOTHING THAT WAS THERE BEFORE THE SWITCH WAS TURNED ON IS EVER SENT BY IT. Only this code makes a `scheduled`
 * row, only for a house that arrived after the switch was turned on, and its release checks that again.
 * The kill switch stops everything: while it is set nothing is drafted or released, and what was waiting to go
 * becomes an ordinary draft, so that nothing fires when the switch is cleared.
 * If a condition stops holding, the switch is turned OFF by the system and the rung taken back down.
 */

export const AUTO_TITLE_ACTION = autoTitleAction.name;
export interface Condition { key: string; ok: boolean; text: string }
export const LETTERS_BY_HAND_NEEDED = 10;
const POSTPONE_MS = 60 * 60 * 1000;
const sha256 = (buffer: Buffer): string => createHash("sha256").update(buffer).digest("hex");

/** What holds for every single one, whatever the switches say. Shown beside the checklist. */
export const ALWAYS: Record<"email" | "letter", string[]> = {
  email: [
    "Only for a house added after you turned this on, that matches your rules below",
    "Only to an agent's address that came with your list or that you typed",
    "One of each kind for a house, never to an address on your do-not-contact list",
    "Never more in a day than your limit",
  ],
  letter: [
    "Only for a house added after you turned this on, that matches your rules below",
    "The title is bought and the letter posted only within your limits",
  ],
};

export interface SettingsView {
  settings: Settings;
  version: number;
  changedAt: string | null;
  /** For each switch: what must hold for it to be on, and whether each does now. */
  conditions: Record<AutoKind, Condition[]>;
  always: typeof ALWAYS;
  mode: PropertyMode;
  /** True while everything is stopped. */
  stopped: boolean;
  /** How many emails and letters are waiting out their time before going without asking. */
  scheduled: number;
}

export function createAuto(deps: PropertyDeps) {
  const { db, tenantId } = deps;
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.tx(tenantId, fn);
  const live = deps.mode === "live";
  const event = (t: Tx, businessId: string, reasonCode: string, summary: string) => roomEvent(t, { tenantId, businessId, reasonCode, summary, now: deps.clock() });

  // ---- the conditions ----

  /** Is the template in force one the client put there (or confirmed), and fit to be used as it stands? */
  async function templateOk(t: Tx, businessId: string, kind: AutoKind, need: string[]): Promise<boolean> {
    const row = (await t.query(
      "select t.change, m.may_approve, m.status from property_templates t join members m on m.member_id = t.changed_by where t.business_id = $1 and t.kind = $2 order by t.version desc limit 1", [businessId, kind])).rows[0];
    if (!row || !need.includes(row.change as string) || row.may_approve !== true || row.status !== "active") return false;
    const stored = await templateForDraft(t, businessId, kind);
    return stored.ok && !hasPlaceholder(`${stored.template.subject ?? ""}\n${stored.template.body}`);
  }

  /** Letters approved by hand and posted, and whether any was cancelled after its yes or complained about. */
  async function letterRecord(t: Tx, businessId: string): Promise<{ byHand: number; cancelled: number; complaints: number }> {
    const counts = (await t.query(
      `select count(*) filter (where l.status = 'sent' and not l.auto)::int as by_hand,
              count(*) filter (where not l.auto and l.status = 'not_sent' and l.not_sent_reason = 'you_said_do_not_send'
                and exists (select 1 from approvals a where a.approval_id = l.approval_id and a.status = 'voided' and a.void_reason = 'not_sent_by_client'))::int as cancelled
         from property_letters l where l.business_id = $1`, [businessId])).rows[0];
    // A complaint: an address a letter was posted to (the house, or where the owner lives) put on the do-not-contact list afterwards.
    const posted = (await t.query(
      "select l.owner_address, l.sent_at, p.address, p.postcode from property_letters l join properties p on p.property_id = l.property_id where l.business_id = $1 and l.status = 'sent' limit 5000", [businessId])).rows;
    const stopped = (await t.query("select value_key, created_at from suppressions where kind = 'postal_address' and (business_id is null or business_id = $1) limit 5000", [businessId])).rows;
    const complaints = posted.filter((l) => {
      const keys = [postalKey(`${l.address} ${l.postcode}`), postalKey(l.owner_address as string)];
      return stopped.some((s) => keys.includes(s.value_key as string) && (s.created_at as Date).getTime() >= (l.sent_at as Date).getTime());
    }).length;
    return { byHand: Number(counts.by_hand), cancelled: Number(counts.cancelled), complaints };
  }

  /** What must hold for one switch to be on, and whether each does. Read fresh every time it matters. */
  async function conditions(t: Tx, businessId: string, kind: AutoKind, s: Settings): Promise<Condition[]> {
    if (kind !== "letter") {
      const limit = s.limits.agentEmailsPerDay;
      return [
        { key: "mailbox", ok: live && deps.mailbox !== null, text: "Your mailbox is connected" },
        { key: "template", ok: await templateOk(t, businessId, kind, ["saved", "confirmed"]), text: `You have saved or confirmed the ${kind === "enquire" ? "enquiry" : "viewing request"} wording` },
        { key: "limit", ok: limit !== null, text: limit !== null ? `A daily limit for emails is set (${limit} a day)` : "A daily limit for emails is set" },
        { key: "rules", ok: s.rules.minProfitRating !== null, text: s.rules.minProfitRating !== null ? `You have said which houses (a profit rating of at least ${s.rules.minProfitRating})` : "You have said which houses (a profit rating of at least a figure you choose)" },
      ];
    }
    const record = await letterRecord(t, businessId);
    const priced = deps.post !== null && typeof deps.post.quotePence === "number" && deps.title !== null && typeof deps.title.feePence === "number";
    return [
      { key: "privacy", ok: (await privacyWording(t, businessId)) !== null, text: "The privacy wording has been supplied" },
      { key: "template", ok: await templateOk(t, businessId, "letter", ["confirmed"]), text: "You have confirmed the letter wording" },
      { key: "providers", ok: live && priced, text: "A post service and a title service are connected" },
      { key: "limits", ok: s.limits.lettersPerDay !== null && s.limits.moneyPencePerMonth !== null && s.rules.minProfitRating !== null, text: "You have set a daily limit for letters, a monthly limit for money, and said which houses" },
      {
        key: "record", ok: record.byHand >= LETTERS_BY_HAND_NEEDED && record.cancelled === 0 && record.complaints === 0,
        text: `${LETTERS_BY_HAND_NEEDED} letters approved by hand and posted, none cancelled or complained about (${record.byHand} so far${record.cancelled > 0 ? `, ${record.cancelled} cancelled` : ""}${record.complaints > 0 ? `, ${record.complaints} complained about` : ""})`,
      },
    ];
  }

  /** The action types a switch stands behind. Enquiries and viewing requests share one. */
  const actionsOf = (kind: AutoKind): string[] => (kind === "letter" ? [AUTO_LETTER_ACTION, AUTO_TITLE_ACTION] : [AUTO_AGENT_EMAIL_ACTION]);
  const stillNeeded = (s: Settings, action: string): boolean => (action === AUTO_AGENT_EMAIL_ACTION ? s.auto.enquire.on || s.auto.viewing.on : s.auto.letter.on);
  const rungOf = async (t: Tx, businessId: string, action: string): Promise<number> => Math.min(await readRung(t, businessId, action), 3);

  // ---- taking something off its timer ----

  /** Back to an ordinary draft: it will not go without a yes. For a letter, the file goes too (a draft has none). */
  async function unschedule(t: Tx, type: "email" | "letter", id: string, reason: string): Promise<void> {
    if (type === "email") await t.query("update property_messages set status = 'draft', auto_send_at = null, not_sent_reason = $2, updated_at = $3 where property_message_id = $1 and status = 'scheduled'", [id, reason, deps.clock()]);
    else await t.query("update property_letters set status = 'draft', auto_send_at = null, not_sent_reason = $2, pdf = null, pdf_sha256 = null, updated_at = $3 where property_letter_id = $1 and status = 'scheduled'", [id, reason, deps.clock()]);
  }
  async function unscheduleAll(t: Tx, businessId: string, kinds: readonly AutoKind[], reason: string): Promise<number> {
    const now = deps.clock();
    let n = 0;
    const emails = kinds.filter((k) => k !== "letter");
    if (emails.length > 0) n += (await t.query("update property_messages set status = 'draft', auto_send_at = null, not_sent_reason = $3, updated_at = $4 where business_id = $1 and status = 'scheduled' and kind = any ($2::text[])", [businessId, emails, reason, now])).rowCount ?? 0;
    if (kinds.includes("letter")) n += (await t.query("update property_letters set status = 'draft', auto_send_at = null, not_sent_reason = $2, pdf = null, pdf_sha256 = null, updated_at = $3 where business_id = $1 and status = 'scheduled'", [businessId, reason, now])).rowCount ?? 0;
    return n;
  }

  /** A condition stopped holding: the system turns the switch off, takes the rung back down, and nothing waits to go. */
  async function lapse(businessId: string, kind: AutoKind): Promise<void> {
    await tx(async (t) => {
      const current = await readSettings(t, businessId);
      if (!current.settings.auto[kind].on) return;
      const next: Settings = { ...current.settings, auto: { ...current.settings.auto, [kind]: { on: false, since: null, by: null } } };
      await writeSettings(t, { tenantId, businessId, settings: next, memberId: null, reason: "a condition for sending without asking stopped holding", now: deps.clock() });
      for (const action of actionsOf(kind)) {
        if (!stillNeeded(next, action) && (await readRung(t, businessId, action)) >= 3) await demoteRung(t, { tenantId, businessId, actionType: action, maxRung: 3, reason: "a condition for the standing instruction stopped holding", now: deps.clock() });
      }
      await unscheduleAll(t, businessId, [kind], "switched_off");
      await event(t, businessId, "auto_switched_off", "Sending without asking was switched off: a condition for it stopped holding");
    });
    deps.changed();
  }

  // ---- the settings, as the client sees and changes them ----

  async function view(): Promise<Answer<SettingsView>> {
    return tx(async (t) => {
      const floor = await propertyFloor(t);
      if (!floor) return { status: 404 as const };
      const current = await readSettings(t, floor.businessId);
      const all = {} as Record<AutoKind, Condition[]>;
      for (const kind of AUTO_KINDS) all[kind] = await conditions(t, floor.businessId, kind, current.settings);
      const waiting = (await t.query(
        "select (select count(*)::int from property_messages where business_id = $1 and status = 'scheduled') + (select count(*)::int from property_letters where business_id = $1 and status = 'scheduled') as n", [floor.businessId])).rows[0];
      return {
        status: 200 as const, settings: current.settings, version: current.version, changedAt: current.at ? current.at.toISOString() : null,
        conditions: all, always: ALWAYS, mode: deps.mode, stopped: (await readKillSwitch(t, floor.businessId)) !== null, scheduled: Number(waiting.n),
      };
    });
  }

  /** Change the settings. The client's alone. A switch is turned on only when every one of its conditions holds. */
  async function save(body: unknown): Promise<Answer<SettingsView>> {
    const parsed = settingsPatch.safeParse(body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { status: 422, reason: `${issue?.path.join(".") || "settings"}: ${issue?.code === "unrecognized_keys" ? "there is no such setting" : (issue?.message ?? "not valid")}` };
    }
    const patch = parsed.data;
    const actor = await deps.actor();
    if (!mayApprove(actor)) return { status: 403, reason: "not_permitted" };
    const now = deps.clock();
    const done = await tx(async (t): Promise<Answer<{ businessId: string; before: Settings; after: Settings }>> => {
      const floor = await propertyFloor(t);
      if (!floor) return { status: 404 };
      await lock(t, "property-settings", floor.businessId);
      const before = (await readSettings(t, floor.businessId)).settings;
      const after = merge(before, patch);
      const stopped = (await readKillSwitch(t, floor.businessId)) !== null;
      for (const kind of AUTO_KINDS) {
        const was = before.auto[kind];
        const want = patch.auto?.[kind] ?? was.on;
        if (!want) { after.auto = { ...after.auto, [kind]: { on: false, since: null, by: null } }; continue; }
        if (!was.on && stopped) return { status: 409, reason: "everything_is_stopped" };
        const failing = (await conditions(t, floor.businessId, kind, after)).filter((c) => !c.ok);
        // Not yet on: it cannot be turned on. Already on: this change would take away something it stands on.
        if (failing.length > 0) return { status: 409, reason: `${was.on ? "turn_it_off_first" : "cannot_turn_on"}:${kind}:${failing.map((c) => c.key).join(",")}` };
        after.auto = { ...after.auto, [kind]: was.on ? was : { on: true, since: now.toISOString(), by: actor.memberId } };
      }
      if (JSON.stringify(after) === JSON.stringify(before)) return { status: 200, businessId: floor.businessId, before, after };
      await writeSettings(t, { tenantId, businessId: floor.businessId, settings: after, memberId: actor.memberId, reason: null, now });
      // Turned off: whatever was waiting to go will not go by itself.
      const off = AUTO_KINDS.filter((k) => before.auto[k].on && !after.auto[k].on);
      if (off.length > 0) await unscheduleAll(t, floor.businessId, off, "switched_off");
      await event(t, floor.businessId, "settings_changed", "The client changed their settings");
      return { status: 200, businessId: floor.businessId, before, after };
    });
    if (done.status !== 200) return done;
    // The rung behind each switch, written in the client's name through the one place a rung is raised.
    for (const action of [AUTO_AGENT_EMAIL_ACTION, AUTO_LETTER_ACTION, AUTO_TITLE_ACTION]) {
      const on = stillNeeded(done.after, action);
      const rung = await tx((t) => readRung(t, done.businessId, action));
      if (on !== (rung === 3) && (on || rung > 2)) {
        await setStandingRung(deps.uiDb, deps.actionTypes, { tenantId, businessId: done.businessId, actionType: action, memberId: actor.memberId, on, reason: on ? "sending without asking switched on by the client: every condition held" : "sending without asking switched off by the client", now });
      }
    }
    deps.changed();
    return view();
  }

  // ---- drafting for a house that has just arrived ----

  /** Was the agent's address given in a way an automatic email may use: with the list, or typed by the client? */
  async function agentGivenProperly(t: Tx, house: Row): Promise<boolean> {
    if (!house.agent_email) return false;
    if (house.agent_source === "import") return true;
    return house.agent_source === "typed" && mayApprove(await getMember(t, house.agent_typed_by));
  }

  async function scheduleEmail(businessId: string, propertyId: string, kind: "enquire" | "viewing"): Promise<"lapsed" | "scheduled" | null> {
    const now = deps.clock();
    return tx(async (t) => {
      const s = (await readSettings(t, businessId)).settings;
      const sw = s.auto[kind];
      if (!sw.on || !sw.since || !sw.by) return null;
      if ((await conditions(t, businessId, kind, s)).some((c) => !c.ok) || (await rungOf(t, businessId, AUTO_AGENT_EMAIL_ACTION)) < 3) return "lapsed";
      const house = (await t.query("select * from properties where property_id = $1 and business_id = $2 for update", [propertyId, businessId])).rows[0];
      // Only a house that arrived after the switch was turned on.
      if (!house || house.market !== "on" || (house.created_at as Date).getTime() < new Date(sw.since).getTime()) return null;
      if (!matchesRules(s.rules, house) || !(await agentGivenProperly(t, house))) return null;
      if (await emailBlocked(t, propertyId, house.agent_email)) return null;
      await lock(t, "property-messages", propertyId, kind);
      // One of a kind for a house, ever: if there has been any, by hand or not, there is no automatic one.
      if ((await t.query("select 1 from property_messages where property_id = $1 and kind = $2 limit 1", [propertyId, kind])).rows.length > 0) return null;
      const signer = await clientName(t);
      const stored = await templateForDraft(t, businessId, kind);
      if (!signer || !stored.ok) return null;
      const draft = { kind, ...buildEmail(kind, stored.template, { address: house.address, postcode: house.postcode, agentName: house.agent_name ?? null, clientName: signer, offerAmount: null, askingPrice: Number(house.price), listingUrl: house.listing_url ?? null, contact: stored.contact }), offer_amount: null };
      if (lintAgentEmail(draft, house.agent_email, Number(house.price)).length > 0) return null;
      await t.query(
        `insert into property_messages (property_message_id, tenant_id, business_id, property_id, kind, to_name, to_address, subject, body, status, auto, auto_send_at, created_by, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'scheduled', true, $10, $11, $12, $12)`,
        [randomUUID(), tenantId, businessId, propertyId, kind, house.agent_name ?? null, house.agent_email, draft.subject, draft.body, new Date(now.getTime() + s.waitMinutes * 60_000), sw.by, now]);
      await event(t, businessId, "auto_email_scheduled", "An email to an estate agent was drafted to go without asking, after the wait");
      return "scheduled";
    });
  }

  /** What was spent this month on titles and post, in pence. */
  async function spentThisMonth(t: Tx, businessId: string, now: Date): Promise<number> {
    const row = (await t.query(
      `select (select coalesce(sum(l.cost_pence), 0) from property_letters l, tenants z where l.business_id = $1 and l.status = 'sent' and z.tenant_id = wh_tenant()
                 and date_trunc('month', l.sent_at at time zone z.timezone) = date_trunc('month', $2::timestamptz at time zone z.timezone))
            + (select coalesce(sum(a.cap_units), 0) from actions a, tenants z where a.business_id = $1 and a.cap_key = $3 and a.status <> 'failed' and z.tenant_id = wh_tenant()
                 and date_trunc('month', a.created_at at time zone z.timezone) = date_trunc('month', $2::timestamptz at time zone z.timezone)) as pence`,
      [businessId, now, autoTitleAction.cap.key])).rows[0];
    return Number(row.pence);
  }

  async function scheduleLetter(businessId: string, propertyId: string): Promise<"lapsed" | "scheduled" | null> {
    const now = deps.clock();
    const title = deps.title;
    const post = deps.post;
    const ready = await tx(async (t) => {
      const s = (await readSettings(t, businessId)).settings;
      const sw = s.auto.letter;
      if (!sw.on || !sw.since || !sw.by) return null;
      if ((await conditions(t, businessId, "letter", s)).some((c) => !c.ok) || (await rungOf(t, businessId, AUTO_TITLE_ACTION)) < 3 || (await rungOf(t, businessId, AUTO_LETTER_ACTION)) < 3) return "lapsed" as const;
      const house = (await t.query("select * from properties where property_id = $1 and business_id = $2", [propertyId, businessId])).rows[0];
      if (!house || house.market !== "off" || (house.created_at as Date).getTime() < new Date(sw.since).getTime() || !matchesRules(s.rules, house)) return null;
      if (await letterBlocked(t, propertyId, null)) return null;
      if ((await t.query("select 1 from property_letters where property_id = $1 limit 1", [propertyId])).rows.length > 0) return null;
      // Money: nothing is bought unless the title and the postage both fit under what is left of the month's limit.
      // What is already on its way counts too: the postage of every letter waiting out its time has not been spent yet, and will be.
      const fee = title?.feePence ?? Infinity;
      const quote = post?.quotePence ?? Infinity;
      const waiting = Number((await t.query("select count(*)::int as n from property_letters where business_id = $1 and status = 'scheduled'", [businessId])).rows[0].n);
      if ((await spentThisMonth(t, businessId, now)) + waiting * quote + fee + quote > (s.limits.moneyPencePerMonth ?? 0)) return null;
      return { house, sw: { since: sw.since, by: sw.by }, wait: s.waitMinutes, fee };
    });
    if (ready === null || ready === "lapsed") return ready;
    // The title, through the gateway: its cap in pence, the kill switch, and one purchase per house (the key is the house's).
    const bought = await deps.gateway.submit({
      tenantId, businessId, department: DEPARTMENT, actionType: AUTO_TITLE_ACTION, actionKey: `property-auto-title:${propertyId}`,
      payload: { property_id: propertyId, address: ready.house.address, postcode: ready.house.postcode, title_number: null, fee_pence: ready.fee },
      reason: "Title register for a letter, on the client's standing instruction",
    });
    if (bought.outcome !== "executed") return null;
    return tx(async (t) => {
      const output = (await t.query("select output from actions where action_id = $1", [bought.actionId])).rows[0]?.output as { title_number?: string; owners?: { name: string; address: string[] }[] } | null;
      const owners = Array.isArray(output?.owners) ? output.owners : [];
      // One owner, or several at one address: anything else needs a person to read the title.
      const address = owners[0]?.address?.join("\n") ?? "";
      const name = owners.map((o) => o.name).join(" and ");
      const usable = owners.length > 0 && owners.every((o) => o.address.join("\n") === address) && name.length >= 1 && name.length <= 120 && address.length >= 5 && address.length <= 600;
      const signer = await clientName(t);
      const stored = await templateForDraft(t, businessId, "letter");
      const privacy = await privacyWording(t, businessId);
      if (!signer || !stored.ok) return null;
      await lock(t, "property-letters", propertyId);
      if ((await t.query("select 1 from property_letters where property_id = $1 limit 1", [propertyId])).rows.length > 0) return null;
      const draft = { owner_name: usable ? name : null, owner_address: usable ? address : null, body: buildLetter(stored.template, { ownerName: usable ? name : null, address: ready.house.address, postcode: ready.house.postcode, clientName: signer, contact: stored.contact }) };
      const problems = lintLetter(draft, privacy, signer);
      const go = usable && privacy !== null && problems.length === 0;
      const page = go ? renderLetter(draft, privacy).pdf : null;
      await t.query(
        `insert into property_letters (property_letter_id, tenant_id, business_id, property_id, owner_name, owner_address, title_number, title_entered_by, body, problems, status, not_sent_reason, pdf, pdf_sha256, auto, auto_send_at, created_by, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, true, $15, $16, $17, $17)`,
        [randomUUID(), tenantId, businessId, propertyId, draft.owner_name, draft.owner_address, typeof output?.title_number === "string" ? output.title_number.slice(0, 30) : null, usable ? ready.sw.by : null, draft.body,
         JSON.stringify(problems), go ? "scheduled" : "draft", go ? null : (usable ? "fails_checks" : "title_needs_a_person"), page, page ? sha256(page) : null,
         go ? new Date(now.getTime() + ready.wait * 60_000) : null, ready.sw.by, now]);
      await event(t, businessId, go ? "auto_letter_scheduled" : "auto_letter_needs_a_person", go ? "A letter was drafted to be posted without asking, after the wait" : "A title was bought and its letter needs a person to finish it");
      return go ? ("scheduled" as const) : null;
    });
  }

  /**
   * Houses that have just arrived (an import), or whose agent the client has just typed in: draft what the client's
   * switches say to, each to go after the wait. Does nothing in dry run, with everything stopped, or with every switch off.
   */
  async function consider(businessId: string, propertyIds: string[]): Promise<number> {
    if (!live || propertyIds.length === 0) return 0;
    const start = await tx(async (t) => ({ s: (await readSettings(t, businessId)).settings, stopped: (await readKillSwitch(t, businessId)) !== null }));
    if (start.stopped || !AUTO_KINDS.some((k) => start.s.auto[k].on)) return 0;
    let made = 0;
    const lapsed = new Set<AutoKind>();
    for (const id of propertyIds) {
      for (const kind of AUTO_KINDS) {
        if (!start.s.auto[kind].on || lapsed.has(kind)) continue;
        const r = kind === "letter" ? await scheduleLetter(businessId, id) : await scheduleEmail(businessId, id, kind);
        if (r === "lapsed") { lapsed.add(kind); await lapse(businessId, kind); }
        if (r === "scheduled") made += 1;
      }
    }
    if (made > 0) deps.changed();
    return made;
  }

  // ---- when the wait is over ----

  type Held = { go: false; lapsed?: AutoKind } | { go: true; row: Row };
  const isGo = (h: Held): h is { go: true; row: Row } => h.go;
  const sentToday = async (t: Tx, table: "property_messages" | "property_letters", businessId: string, now: Date): Promise<number> => Number((await t.query(
    `select count(*)::int as n from ${table} x, tenants z where x.business_id = $1 and z.tenant_id = wh_tenant() and x.status in ('sent', 'sending') and (coalesce(x.sent_at, x.updated_at) at time zone z.timezone)::date = $2::date`,
    [businessId, await tenantDay(t, now)])).rows[0].n);
  const postpone = (t: Tx, table: "property_messages" | "property_letters", key: string, id: string, reason: string, now: Date) =>
    t.query(`update ${table} set auto_send_at = $2, not_sent_reason = $3, updated_at = $4 where ${key} = $1 and status = 'scheduled'`, [id, new Date(now.getTime() + POSTPONE_MS), reason, now]);

  /** Everything that must still be true of one email in the moment before it goes. */
  async function checkEmail(t: Tx, id: string, now: Date): Promise<Held> {
    const row = (await t.query("select * from property_messages where property_message_id = $1 for update", [id])).rows[0];
    if (!row || row.status !== "scheduled") return { go: false };
    const kind = row.kind as "enquire" | "viewing";
    const stop = async (reason: string): Promise<Held> => { await unschedule(t, "email", id, reason); return { go: false }; };
    const s = (await readSettings(t, row.business_id)).settings;
    const sw = s.auto[kind];
    // Drafted before the switch was (last) turned on: never sent by it.
    if (!sw?.on || !sw.since || new Date(sw.since).getTime() > (row.created_at as Date).getTime()) return stop("switched_off");
    if ((await conditions(t, row.business_id, kind, s)).some((c) => !c.ok) || (await rungOf(t, row.business_id, AUTO_AGENT_EMAIL_ACTION)) < 3) { await unschedule(t, "email", id, "switched_off"); return { go: false, lapsed: kind }; }
    const house = (await t.query("select * from properties where property_id = $1", [row.property_id])).rows[0];
    if (!house || !matchesRules(s.rules, house)) return stop("no_longer_matches_your_rules");
    if (house.agent_email !== row.to_address || !(await agentGivenProperly(t, house))) return stop("agent_changed");
    if (lintAgentEmail({ kind, subject: row.subject, body: row.body, offer_amount: null }, row.to_address, await askingPrice(t, row.property_id)).length > 0) return stop("fails_checks");
    const blocked = await emailBlocked(t, row.property_id, row.to_address);
    if (blocked) {
      await t.query("update property_messages set status = 'not_sent', auto_send_at = null, not_sent_reason = $2, updated_at = $3 where property_message_id = $1", [id, blocked, now]);
      return { go: false };
    }
    if ((await t.query("select 1 from property_messages where property_id = $1 and kind = $2 and property_message_id <> $3 and status in ('waiting', 'approved', 'sending', 'sent') limit 1", [row.property_id, kind, id])).rows.length > 0) return stop("already_one_for_this_house");
    // The client's own limit for a day, over every email to an agent that has gone today, by hand or not.
    if ((await sentToday(t, "property_messages", row.business_id, now)) >= (s.limits.agentEmailsPerDay ?? 0)) { await postpone(t, "property_messages", "property_message_id", id, "daily_limit", now); return { go: false }; }
    return { go: true, row };
  }

  async function checkLetter(t: Tx, id: string, now: Date): Promise<Held> {
    const row = (await t.query("select * from property_letters where property_letter_id = $1 for update", [id])).rows[0];
    if (!row || row.status !== "scheduled") return { go: false };
    const stop = async (reason: string): Promise<Held> => { await unschedule(t, "letter", id, reason); return { go: false }; };
    const s = (await readSettings(t, row.business_id)).settings;
    const sw = s.auto.letter;
    if (!sw.on || !sw.since || new Date(sw.since).getTime() > (row.created_at as Date).getTime()) return stop("switched_off");
    if ((await conditions(t, row.business_id, "letter", s)).some((c) => !c.ok) || (await rungOf(t, row.business_id, AUTO_LETTER_ACTION)) < 3) { await unschedule(t, "letter", id, "switched_off"); return { go: false, lapsed: "letter" }; }
    const house = (await t.query("select * from properties where property_id = $1", [row.property_id])).rows[0];
    if (!house || !matchesRules(s.rules, house)) return stop("no_longer_matches_your_rules");
    const privacy = await privacyWording(t, row.business_id);
    // What goes is the file that was shown during the wait: the same words and the same small print.
    if (!privacy || !row.pdf || sha256(renderLetter(row, privacy).pdf) !== row.pdf_sha256) return stop("letter_changed");
    if (lintLetter(row, privacy, await clientName(t)).length > 0) return stop("fails_checks");
    const blocked = await letterBlocked(t, row.property_id, row.owner_address);
    if (blocked) {
      await t.query("update property_letters set status = 'not_sent', auto_send_at = null, not_sent_reason = $2, updated_at = $3 where property_letter_id = $1", [id, blocked, now]);
      return { go: false };
    }
    if ((await spentThisMonth(t, row.business_id, now)) + (deps.post?.quotePence ?? Infinity) > (s.limits.moneyPencePerMonth ?? 0)) return stop("monthly_limit");
    if ((await sentToday(t, "property_letters", row.business_id, now)) >= (s.limits.lettersPerDay ?? 0)) { await postpone(t, "property_letters", "property_letter_id", id, "daily_limit", now); return { go: false }; }
    return { go: true, row };
  }

  /** Put one to the gateway, whose own checks come last, and make sure it is never left to be tried for ever. */
  async function release(businessId: string, type: "email" | "letter", id: string): Promise<void> {
    const now = deps.clock();
    const held = await tx((t) => (type === "email" ? checkEmail(t, id, now) : checkLetter(t, id, now)));
    if (!isGo(held)) {
      if (held.lapsed) await lapse(businessId, held.lapsed);
      return;
    }
    const row = held.row;
    const table = type === "email" ? "property_messages" : "property_letters";
    const key = type === "email" ? "property_message_id" : "property_letter_id";
    const result = await deps.gateway.submit({
      tenantId, businessId: row.business_id, department: DEPARTMENT, actionType: type === "email" ? AUTO_AGENT_EMAIL_ACTION : AUTO_LETTER_ACTION,
      actionKey: `property-auto-${type}:${id}:${randomUUID()}`, payload: type === "email" ? autoPayloadOf(row) : letterPayloadOf(row),
      reason: type === "email" ? "Email to an estate agent, on the client's standing instruction" : "Letter to the owner of a house, on the client's standing instruction",
    });
    await tx(async (t) => {
      if (result.outcome === "executed") return void (await event(t, row.business_id, type === "email" ? "auto_email_sent" : "auto_letter_posted", type === "email" ? "An email to an estate agent went without asking, as the client set" : "A letter was posted without asking, as the client set"));
      // The day's cap at the gateway: it waits and is tried again, not dropped.
      if (result.outcome === "refused" && result.reason === "cap_exceeded") return void (await postpone(t, table, key, id, "daily_limit", now));
      // A yes was asked for after all (the rung had just gone down): that wait is withdrawn, and it is an ordinary draft.
      if (result.outcome === "waiting_approval") await voidApproval(t, { tenantId, approvalId: result.approvalId, reason: "not_automatic_any_more", actionType: type === "email" ? AUTO_AGENT_EMAIL_ACTION : AUTO_LETTER_ACTION, now, summary: "A message that was to go without asking will wait for a yes instead" });
      // Anything else (stopped, refused, failed before it left): it does not go by itself, and it is not tried again.
      await unschedule(t, type, id, result.outcome === "refused" ? result.reason : "not_sent");
    });
  }

  /** On the minute. Everything stopped: nothing waits to go any more. Otherwise, whatever is due is released. */
  async function tick(businessId: string): Promise<{ released: number; stopped: number }> {
    const now = deps.clock();
    const state = await tx(async (t) => {
      if ((await readKillSwitch(t, businessId)) !== null) return { stopped: await unscheduleAll(t, businessId, AUTO_KINDS, "everything_was_stopped"), due: [] };
      const emails = (await t.query("select property_message_id as id from property_messages where business_id = $1 and status = 'scheduled' and auto_send_at <= $2 order by auto_send_at limit 50", [businessId, now])).rows;
      const letters = (await t.query("select property_letter_id as id from property_letters where business_id = $1 and status = 'scheduled' and auto_send_at <= $2 order by auto_send_at limit 50", [businessId, now])).rows;
      return { stopped: 0, due: [...emails.map((r) => ({ type: "email" as const, id: r.id as string })), ...letters.map((r) => ({ type: "letter" as const, id: r.id as string }))] };
    });
    for (const d of state.due) await release(businessId, d.type, d.id);
    if (state.due.length > 0 || state.stopped > 0) deps.changed();
    return { released: state.due.length, stopped: state.stopped };
  }

  return { view, save, consider, tick, conditions };
}

export type Auto = ReturnType<typeof createAuto>;
