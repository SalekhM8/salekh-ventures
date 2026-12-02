import { formatPounds } from "./common.js";

/**
 * The words a draft starts with. A template is text with NAMED PLACEHOLDERS, {{address}} and the like, filled by
 * plain code from the house's own row: no model writes any of this, and nothing is filled in that the row does not
 * hold. The defaults are below. A client may save wording of their own (property/template-store.ts); whoever wrote
 * it, a template must keep the rules in `validateTemplate`, checked on every save and again every time a draft is
 * built from it.
 *
 * A part in [square brackets] is something only the client knows; a draft cannot be approved while one is left.
 *
 * THE DEFAULT WORDINGS ARE FOR THE OWNER AND THE CLIENT TO SIGN OFF (see DECISIONS.md).
 */

export type MessageKind = "enquire" | "viewing" | "offer";
export const MESSAGE_KINDS: readonly MessageKind[] = ["enquire", "viewing", "offer"];
export type TemplateKind = MessageKind | "letter" | "contact";
export const TEMPLATE_KINDS: readonly TemplateKind[] = ["enquire", "viewing", "offer", "letter", "contact"];

export interface Template { subject: string | null; body: string }

/** What stands where the offer's figure goes until the client types one. */
export const OFFER_FIGURE_PLACEHOLDER = "£[the amount you are offering]";
/** Every offer says this. Checked on every template, every draft and every edit. */
export const SUBJECT_TO_CONTRACT = "subject to contract";
const OWNER_NAME_PLACEHOLDER = "[the owner's name, from the title]";

/**
 * The fixed list of placeholders, by kind. Nothing else in double curly brackets is accepted.
 *   address         the house: "12 Example Road, AB1 2CD"
 *   asking_price    the asking price of a house on the market
 *   offer_figure    the figure the client typed (an offer only)
 *   client_name     the client, who signs
 *   client_contact  the client's own line saying how to reach them
 *   agent_name      the estate agent's name, when a person gave one
 *   listing_link    the listing's own link: the only link a template may carry
 *   owner_name      the owner's name from the title (a letter only)
 */
const EMAIL_PLACEHOLDERS = ["address", "asking_price", "client_name", "client_contact", "agent_name", "listing_link"];
export const PLACEHOLDERS: Record<TemplateKind, string[]> = {
  enquire: EMAIL_PLACEHOLDERS,
  viewing: EMAIL_PLACEHOLDERS,
  offer: ["address", "asking_price", "offer_figure", "client_name", "client_contact", "agent_name", "listing_link"],
  // The closing of a letter (the sender's name and contact line) is added by code, so a letter's own words need neither.
  letter: ["address", "client_name", "owner_name"],
  contact: [],
};

export const DEFAULT_TEMPLATES: Record<TemplateKind, Template> = {
  enquire: {
    subject: "Enquiry about {{address}}",
    body: "Hello {{agent_name}},\n\nI am interested in {{address}}, which I understand you are marketing.\n\nCould you tell me whether it is still available, and whether there is anything a buyer should know about it?\n\nKind regards,\n{{client_name}}",
  },
  viewing: {
    subject: "Viewing request: {{address}}",
    body: "Hello {{agent_name}},\n\nI would like to arrange a viewing of {{address}}.\n\n[Say which days and times suit you.]\n\nKind regards,\n{{client_name}}",
  },
  offer: {
    subject: `Offer for {{address}}, ${SUBJECT_TO_CONTRACT}`,
    body: `Hello {{agent_name}},\n\nI would like to offer {{offer_figure}} for {{address}}, ${SUBJECT_TO_CONTRACT}.\n\n[Say here anything the agent should know about your position as a buyer, or take this line out.]\n\nPlease would you put this offer to the seller and let me know their answer.\n\nKind regards,\n{{client_name}}`,
  },
  // Deliberately bare: who the client is, why they are writing and how to reach them are theirs to say.
  letter: {
    subject: null,
    body: "Dear {{owner_name}},\n\nI am writing to ask whether you would consider selling {{address}}.\n\n[Say here, in your own words, who you are and why you are writing.]\n\n[Say here how the owner can reach you.]",
  },
  // No default: how to reach the client is the client's to say. An empty line is simply left out.
  contact: { subject: null, body: "" },
};

export const MAX_TEMPLATE_SUBJECT = 120;
export const MAX_EMAIL_TEMPLATE = 3000;
export const MAX_LETTER_TEMPLATE = 2000;
export const MAX_CONTACT_LINE = 200;

const PLACEHOLDER = /\{\{\s*([a-z_]+)\s*\}\}/g;
const URL_LIKE = /https?:\/\/|\bwww\.|\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|co\.uk|org\.uk|uk|org|net|io|ai|app|dev|info|biz)\b/i;
const MONEY = /[£$€]\s?\d/;

/** The placeholders a text uses, and whether any curly bracket is left that is not one. */
function placeholdersIn(text: string): { names: string[]; stray: boolean } {
  const names = [...text.matchAll(PLACEHOLDER)].map((m) => m[1] as string);
  return { names, stray: /[{}]/.test(text.replace(PLACEHOLDER, "")) };
}

/**
 * What is wrong with a template, in plain words. Empty: it may be saved and used. These are the rules no edit can
 * remove; the checks on each DRAFT (lintAgentEmail, lintLetter) still apply to whatever a template produces.
 */
export function validateTemplate(kind: string, template: { subject?: string | null; body?: string | null }): string[] {
  if (!(TEMPLATE_KINDS as readonly string[]).includes(kind)) return ["there is no template of that kind"];
  const k = kind as TemplateKind;
  const problems: string[] = [];
  const email = k === "enquire" || k === "viewing" || k === "offer";
  const subject = template.subject ?? null;
  const body = typeof template.body === "string" ? template.body : "";
  if (email) {
    if (!subject || !subject.trim()) problems.push("the subject is empty");
    else {
      if (subject.length > MAX_TEMPLATE_SUBJECT) problems.push(`the subject is longer than ${MAX_TEMPLATE_SUBJECT} characters`);
      if (/[\r\n]/.test(subject)) problems.push("the subject has a line break in it");
    }
  } else if (subject !== null) problems.push(k === "letter" ? "a letter has no subject" : "the contact line has no subject");
  if (!body.trim()) {
    // The contact line may be empty: that is "no contact line".
    if (k !== "contact") problems.push("the message is empty");
  }
  const limit = k === "contact" ? MAX_CONTACT_LINE : k === "letter" ? MAX_LETTER_TEMPLATE : MAX_EMAIL_TEMPLATE;
  if (body.length > limit) problems.push(`it is longer than ${limit.toLocaleString("en-GB")} characters`);
  if (k === "contact" && /[\r\n]/.test(body.trim())) problems.push("the contact line must be one line");

  const text = `${subject ?? ""}\n${body}`;
  const used = placeholdersIn(text);
  if (used.stray) problems.push("it has a curly bracket that is not part of a placeholder: a placeholder is written like {{address}}");
  for (const name of [...new Set(used.names)]) {
    if (PLACEHOLDERS[k].includes(name)) continue;
    problems.push(k === "contact" ? `the contact line takes no placeholder ({{${name}}})`
      : Object.values(PLACEHOLDERS).some((list) => list.includes(name)) ? `{{${name}}} cannot be used in this template`
      : `it does not know the placeholder {{${name}}}`);
  }
  // No links: the one link a template may carry is the listing's own, as {{listing_link}}.
  if (URL_LIKE.test(k === "contact" ? body.replace(/\S+@\S+/g, "") : text.replace(PLACEHOLDER, ""))) problems.push("it has a link or a web address in it: the only link allowed is the listing's own, as {{listing_link}}");
  // No figure typed into a template: a price comes from the house ({{asking_price}}) or from the client ({{offer_figure}}).
  if (k !== "contact" && MONEY.test(text)) problems.push("it has a money figure typed into it: use {{asking_price}} or {{offer_figure}}");
  if (k === "offer") {
    if (!body.toLowerCase().includes(SUBJECT_TO_CONTRACT)) problems.push(`an offer must say "${SUBJECT_TO_CONTRACT}" in the message`);
    if (!placeholdersIn(body).names.includes("offer_figure")) problems.push("an offer must state the figure, as {{offer_figure}}, in the message");
  }
  return problems;
}

/** Put the values in. An empty value takes its space with it, or its whole line when it stood alone on one. */
export function fillTemplate(text: string, values: Record<string, string>): string {
  const empty = (name: string) => (values[name] ?? "") === "";
  return text
    .split("\n")
    .filter((line) => { const m = /^\s*\{\{\s*([a-z_]+)\s*\}\}\s*$/.exec(line); return !(m && empty(m[1] as string)); })
    .join("\n")
    .replace(/ ?\{\{\s*([a-z_]+)\s*\}\}/g, (whole, name: string) => (empty(name) ? "" : `${whole.startsWith(" ") ? " " : ""}${values[name]}`));
}

export interface EmailFacts {
  address: string;
  postcode: string;
  /** The agent's name, if a person gave one. */
  agentName: string | null;
  /** The client, whose mailbox it goes from and who signs it. */
  clientName: string;
  /** Whole pounds. Only for an offer, and only once the client has typed it. */
  offerAmount: number | null;
  askingPrice?: number | null;
  listingUrl?: string | null;
  /** The client's own contact line, when they have set one. */
  contact?: string | null;
}

/** An email from a template (which must already have passed `validateTemplate`). */
export function buildEmail(_kind: MessageKind, template: Template, f: EmailFacts): { subject: string; body: string } {
  const values = {
    address: `${f.address}, ${f.postcode}`,
    asking_price: f.askingPrice === null || f.askingPrice === undefined ? "" : formatPounds(f.askingPrice),
    offer_figure: f.offerAmount === null ? OFFER_FIGURE_PLACEHOLDER : formatPounds(f.offerAmount),
    client_name: f.clientName, client_contact: f.contact ?? "", agent_name: f.agentName ?? "", listing_link: f.listingUrl ?? "",
  };
  return { subject: fillTemplate(template.subject ?? "", values).replace(/\s+/g, " ").trim(), body: fillTemplate(template.body, values).trim() };
}

/** The default wording of one email, filled. */
export const emailTemplate = (kind: MessageKind, f: EmailFacts): { subject: string; body: string } => buildEmail(kind, DEFAULT_TEMPLATES[kind], f);

/** Put a new figure into an offer's wording wherever the old one (or the placeholder) stands. */
export function withOfferFigure(body: string, from: number | null, to: number | null): string {
  const next = to === null ? OFFER_FIGURE_PLACEHOLDER : formatPounds(to);
  const old = from === null ? OFFER_FIGURE_PLACEHOLDER : formatPounds(from);
  return body.split(old).join(next);
}

export interface LetterFacts {
  ownerName: string | null;
  address: string;
  postcode: string;
  clientName: string;
  contact?: string | null;
}

/**
 * THE CLOSING OF A LETTER IS LOCKED. It says who the letter is from, and it is added by code after the template's
 * own words: no template holds it, so no edit to a template can change or remove it, and the checks on a letter
 * (lintLetter) refuse a draft from which it has been taken out.
 */
export const LETTER_SIGN_OFF = "Yours sincerely,";
export const letterClosing = (clientName: string, contact: string | null | undefined): string => `${LETTER_SIGN_OFF}\n\n${clientName}${contact?.trim() ? `\n${contact.trim()}` : ""}`;

/** Does this letter still end with the closing that names this sender (with or without a contact line under the name)? */
export function hasLetterClosing(body: string, clientName: string): boolean {
  const lines = body.trimEnd().split("\n");
  const at = lines.lastIndexOf(LETTER_SIGN_OFF);
  if (at < 0) return false;
  const rest = lines.slice(at + 1);
  // "Yours sincerely," / blank / the name / at most one more line (how to reach them). Nothing after that.
  return rest.length >= 2 && rest.length <= 3 && rest[0] === "" && rest[1] === clientName && (rest.length === 2 || (rest[2] as string).trim() !== "");
}

/** A letter from a template: the template's words, then the locked closing. */
export function buildLetter(template: Template, f: LetterFacts): string {
  const words = fillTemplate(template.body, { address: `${f.address}, ${f.postcode}`, client_name: f.clientName, owner_name: f.ownerName ?? OWNER_NAME_PLACEHOLDER }).trim();
  return `${words}\n\n${letterClosing(f.clientName, f.contact)}`;
}

/** The default letter, filled. */
export const letterTemplate = (f: LetterFacts): string => buildLetter(DEFAULT_TEMPLATES.letter, f);

/**
 * THE PRIVACY WORDING IS NOT WRITTEN HERE, ON PURPOSE.
 *
 * A letter to a private individual must tell them who is writing, why, where their name and address came from
 * and how to ask not to be contacted again. That wording needs proper advice and the client's agreement. It has
 * not been supplied, and none is invented in this code. Until the owner stores the agreed wording (the setting
 * `property.letter_wording`), every letter carries the block below in its place, clearly marked, and no letter
 * can be posted for real: live mode refuses it before a yes is asked for and again before anything is posted.
 * It is not part of any template: the client cannot edit it or take it out.
 */
export const PRIVACY_PLACEHOLDER =
  "[PRIVACY WORDING NOT SUPPLIED. This block is a placeholder. The wording that tells the owner of the house who is writing, why, where their name and address came from and how to ask not to be contacted again has not been agreed. This letter cannot be posted until it has been.]";
export const LETTER_WORDING_KEY = "property.letter_wording";
export const MAX_PRIVACY_CHARS = 1500;

/** The made-up house a preview is filled with. Nothing about it is real. */
export const SAMPLE = {
  address: "1 Sample Street", postcode: "ZZ1 1ZZ", askingPrice: 200000, offerAmount: 190000, agentName: "Sample Agents",
  ownerName: "A. Sample-Owner", listingUrl: "https://listing.example/sample",
};
