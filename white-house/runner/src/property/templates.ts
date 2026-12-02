import { formatPounds } from "./common.js";

/**
 * The words a draft starts with. Templates filled by plain code from the house's own row: no model writes any of
 * this, and nothing here states a fact the row does not hold. A part in [square brackets] is something only the
 * client knows; a draft cannot be approved while one is left in it.
 *
 * THESE WORDINGS ARE DEFAULTS FOR THE OWNER AND THE CLIENT TO SIGN OFF (see DECISIONS.md). The client edits every
 * draft before approving it in any case.
 */

export type MessageKind = "enquire" | "viewing" | "offer";
export const MESSAGE_KINDS: readonly MessageKind[] = ["enquire", "viewing", "offer"];

/** What stands where the offer's figure goes until the client types one. */
export const OFFER_FIGURE_PLACEHOLDER = "£[the amount you are offering]";
/** Every offer says this. Checked by code on every draft and every edit. */
export const SUBJECT_TO_CONTRACT = "subject to contract";

export interface EmailFacts {
  address: string;
  postcode: string;
  /** The agent's name, if a person gave one. */
  agentName: string | null;
  /** The client, whose mailbox it goes from and who signs it. */
  clientName: string;
  /** Whole pounds. Only for an offer, and only once the client has typed it. */
  offerAmount: number | null;
}

export function emailTemplate(kind: MessageKind, f: EmailFacts): { subject: string; body: string } {
  const hello = f.agentName ? `Hello ${f.agentName},` : "Hello,";
  const where = `${f.address}, ${f.postcode}`;
  const sign = `Kind regards,\n${f.clientName}`;
  switch (kind) {
    case "enquire":
      return {
        subject: `Enquiry about ${where}`,
        body: `${hello}\n\nI am interested in ${where}, which I understand you are marketing.\n\nCould you tell me whether it is still available, and whether there is anything a buyer should know about it?\n\n${sign}`,
      };
    case "viewing":
      return {
        subject: `Viewing request: ${where}`,
        body: `${hello}\n\nI would like to arrange a viewing of ${where}.\n\n[Say which days and times suit you.]\n\n${sign}`,
      };
    case "offer":
      return {
        subject: `Offer for ${where}, ${SUBJECT_TO_CONTRACT}`,
        body: `${hello}\n\nI would like to offer ${f.offerAmount === null ? OFFER_FIGURE_PLACEHOLDER : formatPounds(f.offerAmount)} for ${where}, ${SUBJECT_TO_CONTRACT}.\n\n[Say here anything the agent should know about your position as a buyer, or take this line out.]\n\nPlease would you put this offer to the seller and let me know their answer.\n\n${sign}`,
      };
  }
}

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
}

/**
 * The letter to the owner of a house that is not on the market. Deliberately bare: who the client is, why they
 * are writing and how to reach them are theirs to say, in their own words.
 */
export function letterTemplate(f: LetterFacts): string {
  return [
    `Dear ${f.ownerName ?? "[the owner's name, from the title]"},`,
    `I am writing to ask whether you would consider selling ${f.address}, ${f.postcode}.`,
    "[Say here, in your own words, who you are and why you are writing.]",
    "[Say here how the owner can reach you.]",
    `Yours sincerely,\n\n${f.clientName}`,
  ].join("\n\n");
}

/**
 * THE PRIVACY WORDING IS NOT WRITTEN HERE, ON PURPOSE.
 *
 * A letter to a private individual must tell them who is writing, why, where their name and address came from
 * and how to ask not to be contacted again. That wording needs proper advice and the client's agreement. It has
 * not been supplied, and none is invented in this code. Until the owner stores the agreed wording (the setting
 * `property.letter_wording`), every letter carries the block below in its place, clearly marked, and no letter
 * can be posted for real: live mode refuses it before a yes is asked for and again before anything is posted.
 */
export const PRIVACY_PLACEHOLDER =
  "[PRIVACY WORDING NOT SUPPLIED. This block is a placeholder. The wording that tells the owner of the house who is writing, why, where their name and address came from and how to ask not to be contacted again has not been agreed. This letter cannot be posted until it has been.]";
export const LETTER_WORDING_KEY = "property.letter_wording";
export const MAX_PRIVACY_CHARS = 1500;
