import { z } from "zod";

/**
 * The closed list of action types (BRIEF.md section 8). An action that is
 * not defined here cannot be carried out by anything. Adding one is a
 * reviewed code change, never config and never an agent's choice.
 */

export type Rung = 1 | 2 | 3 | 4;

export interface CapRule<P> {
  /** Which cap in config (kind "cap") this action counts against. */
  key: string;
  /** "day" is the tenant's calendar day. "hour" is the last 60 minutes. */
  window: "day" | "hour";
  /** How much of the cap one action with this payload uses. */
  units: (payload: P) => number;
}

export interface ActionType<P = any> {
  /** For example "ads.pause_adset". */
  name: string;
  /** The payload shape. Anything else is refused. */
  payload: z.ZodType<P>;
  /** The hard ceiling: the highest rung this action may ever reach, whatever config says. */
  maxRung: Rung;
  /** The cap that applies. Every action type has one. */
  cap: CapRule<P>;
  /** Whether the outside system lets the action be undone. Recorded on every action. */
  undoable: boolean;
  /** The connector that carries it out. */
  connector: string;
  /**
   * True when the payload holds personal data (an address, a message). The gateway then keeps it out of the
   * event stream altogether: events carry its hash, and the payload itself lives only in the approval and
   * the audit row.
   */
  privatePayload?: boolean;
  /**
   * True for the few action types a CLIENT may put on a standing instruction: a member who may approve each one by
   * hand may say "these go without asking" (rung 3) and take that back (rung 2), through `setStandingRung`. Every
   * other action type is raised by an owner alone, one rung at a time.
   */
  standing?: boolean;
}

export interface ActionTypeRegistry {
  get(name: string): ActionType | undefined;
  names(): string[];
}

export function createActionTypeRegistry(types: readonly ActionType[]): ActionTypeRegistry {
  const byName = new Map<string, ActionType>();
  for (const type of types) {
    if (byName.has(type.name)) throw new Error(`action type ${type.name} is defined twice`);
    if (![1, 2, 3, 4].includes(type.maxRung)) throw new Error(`action type ${type.name} has no valid ceiling`);
    byName.set(type.name, Object.freeze({ ...type }));
  }
  return {
    get: (name) => byName.get(name),
    names: () => [...byName.keys()],
  };
}

// ---------------------------------------------------------------------------
// The dummy action. Phase 1 has this one action type and no real ones.
// ---------------------------------------------------------------------------

export const dummyPayload = z.strictObject({
  target: z.string().min(1).max(200),
  units: z.number().int().positive().max(1000),
});

export type DummyPayload = z.infer<typeof dummyPayload>;

/** Sets `target` to `units` on the in-memory dummy connector. Touches nothing real. */
export const dummyAction: ActionType<DummyPayload> = {
  name: "dummy.action",
  payload: dummyPayload,
  maxRung: 4,
  cap: { key: "dummy_units_per_day", window: "day", units: (payload) => payload.units },
  undoable: true,
  connector: "dummy",
};

// ---------------------------------------------------------------------------
// The test enquiry by email (mystery shop). The first action type that reaches
// anyone outside the house.
// ---------------------------------------------------------------------------

const uuidText = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

export const enquiryPayload = z.strictObject({
  /** The row in `enquiries` this is. The connector sends only what that row says. */
  enquiry_id: uuidText,
  prospect_id: uuidText,
  to: z.string().email().max(254),
  subject: z.string().min(1).max(200),
  body: z.string().min(1).max(2000),
});

export type EnquiryPayload = z.infer<typeof enquiryPayload>;

/**
 * Send one short enquiry from the test mailbox to a business's published
 * address. Hard ceiling: rung 3 (act and tell Salekh). It can never be
 * silent. It cannot be undone: an email cannot be unsent.
 */
export const enquiryAction: ActionType<EnquiryPayload> = {
  name: "enquiry.send_email",
  payload: enquiryPayload,
  maxRung: 3,
  // One enquiry is one unit of the day's allowance.
  cap: { key: "enquiries_per_day", window: "day", units: () => 1 },
  undoable: false,
  connector: "mail",
  privatePayload: true,
};

// ---------------------------------------------------------------------------
// The follow-up email after a call. Sent from the OWNER's mailbox, to an address
// Salekh gave, about a call he made. Never to an address the system found.
// ---------------------------------------------------------------------------

export const followupPayload = z.strictObject({
  /** The row in `followups` this is. The connector sends only what that row says. */
  followup_id: uuidText,
  prospect_id: uuidText,
  to: z.string().email().max(254),
  subject: z.string().min(1).max(200),
  body: z.string().min(1).max(4000),
});

export type FollowupPayload = z.infer<typeof followupPayload>;

/**
 * Send one follow-up email from the owner's mailbox. Seeded at rung 2 (each needs his yes); the owner may raise it
 * to rung 3 ("don't ask me for this kind") and lower it again. Hard ceiling: rung 3, never silent. Cannot be undone.
 */
export const followupAction: ActionType<FollowupPayload> = {
  name: "followup.send_email",
  payload: followupPayload,
  maxRung: 3,
  cap: { key: "followups_per_day", window: "day", units: () => 1 },
  undoable: false,
  connector: "owner-mail",
  privatePayload: true,
};

// ---------------------------------------------------------------------------
// The Property room, for a client who buys houses. Three actions, and every one
// of them is "financial or contractual" in the sense of BRIEF.md section 6: an
// email from the client's own mailbox to an estate agent (which may carry an
// offer), a letter posted in the client's name, and a title bought with money.
// Hard ceiling for all three: rung 2. Each one needs the client's yes, for good.
// ---------------------------------------------------------------------------

export const agentEmailPayload = z.strictObject({
  /** The row in `property_messages` this is. The connector sends only what that row says. */
  message_id: uuidText,
  property_id: uuidText,
  kind: z.enum(["enquire", "viewing", "offer"]),
  /** Given by a person: typed, or supplied in the list file. Never guessed, never looked up. */
  to: z.string().email().max(254),
  subject: z.string().min(1).max(200),
  body: z.string().min(1).max(4000),
  /** Whole pounds, typed by the client. An offer has one; nothing else may. */
  offer_amount: z.number().int().positive().max(100_000_000).nullable(),
}).refine((p) => (p.kind === "offer") === (p.offer_amount !== null), { message: "an offer carries its figure, and only an offer does" });

export type AgentEmailPayload = z.infer<typeof agentEmailPayload>;

/** Send one email to an estate agent from the CLIENT's own mailbox. Ceiling: rung 2. Cannot be undone. */
export const agentEmailAction: ActionType<AgentEmailPayload> = {
  name: "property.send_agent_email",
  payload: agentEmailPayload,
  maxRung: 2,
  cap: { key: "agent_emails_per_day", window: "day", units: () => 1 },
  undoable: false,
  connector: "property-mail",
  privatePayload: true,
};

export const letterPayload = z.strictObject({
  /** The row in `property_letters` this is. */
  letter_id: uuidText,
  property_id: uuidText,
  /** From the title register, typed in by a person. Post only: this shape has no email or telephone field. */
  owner_name: z.string().min(1).max(120),
  owner_address: z.string().min(5).max(600),
  body: z.string().min(1).max(4000),
  /** The hash of the PDF that was shown. What is posted is that file. */
  pdf_sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export type LetterPayload = z.infer<typeof letterPayload>;

/** Post one letter to the owner of a house that is not on the market. Ceiling: rung 2. Cannot be undone. */
export const postLetterAction: ActionType<LetterPayload> = {
  name: "property.post_letter",
  payload: letterPayload,
  maxRung: 2,
  cap: { key: "letters_per_day", window: "day", units: () => 1 },
  undoable: false,
  connector: "property-post",
  privatePayload: true,
};

export const titlePayload = z.strictObject({
  property_id: uuidText,
  address: z.string().min(3).max(200),
  postcode: z.string().min(5).max(8),
  title_number: z.string().min(1).max(30).nullable(),
  /** What the purchase costs, in pence, as the provider states it. The cap is in pence a day. */
  fee_pence: z.number().int().positive().max(100_000),
});

export type TitlePayload = z.infer<typeof titlePayload>;

/** Buy the title register for one house. Spends money. Ceiling: rung 2. Cannot be undone. */
export const buyTitleAction: ActionType<TitlePayload> = {
  name: "property.buy_title",
  payload: titlePayload,
  maxRung: 2,
  cap: { key: "title_pence_per_day", window: "day", units: (payload) => payload.fee_pence },
  undoable: false,
  connector: "property-title",
  privatePayload: true,
};

// ---- the same three, on the client's standing instruction (ceiling: rung 3) ----
// Separate action types on purpose. The hand-approved ones above keep a ceiling of rung 2 whatever anyone sets, and
// an OFFER has no automatic twin at all: this payload cannot carry one.

export const autoAgentEmailPayload = z.strictObject({
  message_id: uuidText,
  property_id: uuidText,
  /** Never "offer": an offer always needs the client's yes. */
  kind: z.enum(["enquire", "viewing"]),
  to: z.string().email().max(254),
  subject: z.string().min(1).max(200),
  body: z.string().min(1).max(4000),
});
export type AutoAgentEmailPayload = z.infer<typeof autoAgentEmailPayload>;

/** An enquiry or a viewing request sent on the client's standing instruction. Counts against the same daily cap. */
export const autoAgentEmailAction: ActionType<AutoAgentEmailPayload> = {
  name: "property.send_agent_email_auto",
  payload: autoAgentEmailPayload,
  maxRung: 3,
  cap: { key: "agent_emails_per_day", window: "day", units: () => 1 },
  undoable: false,
  connector: "property-mail",
  privatePayload: true,
  standing: true,
};

/** A letter posted on the client's standing instruction. Counts against the same daily cap as one approved by hand. */
export const autoLetterAction: ActionType<LetterPayload> = {
  name: "property.post_letter_auto",
  payload: letterPayload,
  maxRung: 3,
  cap: { key: "letters_per_day", window: "day", units: () => 1 },
  undoable: false,
  connector: "property-post",
  privatePayload: true,
  standing: true,
};

/** A title bought so that such a letter can be written. Spends money: counts against the same cap in pence. */
export const autoTitleAction: ActionType<TitlePayload> = {
  name: "property.buy_title_auto",
  payload: titlePayload,
  maxRung: 3,
  cap: { key: "title_pence_per_day", window: "day", units: (payload) => payload.fee_pence },
  undoable: false,
  connector: "property-title",
  privatePayload: true,
  standing: true,
};

export const propertyAutoActions: readonly ActionType[] = [autoAgentEmailAction, autoLetterAction, autoTitleAction];

/** The Property room's actions. The runtime adds them to its list and holds their connectors. */
export const propertyActions: readonly ActionType[] = [agentEmailAction, postLetterAction, buyTitleAction];

/** The list the runner uses. */
export const actionTypes: ActionTypeRegistry = createActionTypeRegistry([dummyAction, enquiryAction, followupAction]);
