import { isUniqueViolation, lock, type Tx } from "../control/db.js";
import { clientName, mayApprove, propertyFloor, roomEvent, type Answer, type PropertyDeps } from "./common.js";
import { privacyWording } from "./privacy.js";
import {
  buildEmail, buildLetter, DEFAULT_TEMPLATES, letterClosing, PLACEHOLDERS, PRIVACY_PLACEHOLDER, SAMPLE, SUBJECT_TO_CONTRACT, TEMPLATE_KINDS, validateTemplate,
  type MessageKind, type Template, type TemplateKind,
} from "./templates.js";

/**
 * The client's own templates, kept per tenant in `property_templates`. Each save is a new version, in the name of
 * whoever saved it; nothing is ever changed or removed, so the history is whole. No row for a kind means the
 * default wording is in force.
 *
 * Who: the client (a member who may approve) saves and resets. Everyone signed in may read and preview. The owner
 * of a client's tenant reads only: the words that go out in the client's name are the client's.
 *
 * The rules in `validateTemplate` are applied on every save AND every time a template is read to build a draft:
 * a stored template that breaks them (however it came to be stored) is not used, and no draft is made from it.
 *
 * Saving a template touches no draft. A draft is its own stored text, with its own approval.
 */

export interface TemplateView {
  kind: TemplateKind;
  /** 0: the default, never saved. */
  version: number;
  /** true when the words in force are the default's. */
  isDefault: boolean;
  subject: string | null;
  body: string;
  /** The placeholders this kind may use, to offer as chips. */
  placeholders: string[];
  /** What is fixed and shown beside the editor, but is not part of the template and cannot be edited. */
  locked: { name: string; text: string }[];
  /** What is wrong with the stored words, if anything. A template with problems is not used. */
  problems: string[];
  changedAt: string | null;
  changedBy: string | null;
}

const isKind = (kind: string): kind is TemplateKind => (TEMPLATE_KINDS as readonly string[]).includes(kind);
const sameWords = (a: Template, b: Template) => (a.subject ?? null) === (b.subject ?? null) && a.body === b.body;

/** The words in force for one kind: the newest saved version, or the default. */
export async function storedTemplate(tx: Tx, businessId: string, kind: TemplateKind): Promise<{ template: Template; version: number; at: Date | null; by: string | null }> {
  const row = (await tx.query(
    `select t.subject, t.body, t.version, t.created_at, m.display_name from property_templates t left join members m on m.member_id = t.changed_by
      where t.business_id = $1 and t.kind = $2 order by t.version desc limit 1`, [businessId, kind])).rows[0];
  return row
    ? { template: { subject: row.subject ?? null, body: row.body }, version: Number(row.version), at: row.created_at as Date, by: row.display_name ?? null }
    : { template: DEFAULT_TEMPLATES[kind], version: 0, at: null, by: null };
}

/** The client's contact line, or null when none is set. */
export async function contactLine(tx: Tx, businessId: string): Promise<string | null> {
  const stored = await storedTemplate(tx, businessId, "contact");
  const line = stored.template.body.trim();
  return line && validateTemplate("contact", stored.template).length === 0 ? line : null;
}

/** The template to build a draft from, checked again now. `ok: false`: it breaks a rule and must not be used. */
export async function templateForDraft(tx: Tx, businessId: string, kind: Exclude<TemplateKind, "contact">): Promise<{ ok: true; template: Template; contact: string | null } | { ok: false }> {
  const stored = await storedTemplate(tx, businessId, kind);
  if (validateTemplate(kind, stored.template).length > 0) return { ok: false };
  return { ok: true, template: stored.template, contact: await contactLine(tx, businessId) };
}

export function createTemplates(deps: PropertyDeps) {
  const { db, tenantId } = deps;
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.tx(tenantId, fn);

  async function view(t: Tx, businessId: string, kind: TemplateKind): Promise<TemplateView> {
    const stored = await storedTemplate(t, businessId, kind);
    const locked: TemplateView["locked"] = [];
    if (kind === "letter") {
      locked.push({ name: "closing", text: letterClosing((await clientName(t)) ?? "", await contactLine(t, businessId)) });
      locked.push({ name: "privacy", text: (await privacyWording(t, businessId)) ?? PRIVACY_PLACEHOLDER });
    }
    if (kind === "offer") locked.push({ name: "rule", text: `An offer always says "${SUBJECT_TO_CONTRACT}" and states your figure as {{offer_figure}}.` });
    return {
      kind, version: stored.version, isDefault: sameWords(stored.template, DEFAULT_TEMPLATES[kind]),
      subject: stored.template.subject, body: stored.template.body, placeholders: PLACEHOLDERS[kind], locked,
      problems: validateTemplate(kind, stored.template), changedAt: stored.at ? stored.at.toISOString() : null, changedBy: stored.by,
    };
  }

  async function list(): Promise<Answer<{ templates: TemplateView[] }>> {
    return tx(async (t) => {
      const floor = await propertyFloor(t);
      if (!floor) return { status: 404 as const };
      const templates: TemplateView[] = [];
      for (const kind of TEMPLATE_KINDS) templates.push(await view(t, floor.businessId, kind));
      return { status: 200 as const, templates };
    });
  }

  async function get(kind: string): Promise<Answer<{ template: TemplateView; history: { version: number; change: string; by: string | null; at: string }[] }>> {
    if (!isKind(kind)) return { status: 404 };
    return tx(async (t) => {
      const floor = await propertyFloor(t);
      if (!floor) return { status: 404 as const };
      const history = (await t.query(
        `select t.version, t.change, t.created_at, m.display_name from property_templates t left join members m on m.member_id = t.changed_by
          where t.business_id = $1 and t.kind = $2 order by t.version desc limit 200`, [floor.businessId, kind])).rows;
      return {
        status: 200 as const, template: await view(t, floor.businessId, kind),
        history: history.map((h) => ({ version: Number(h.version), change: h.change as string, by: (h.display_name as string | null) ?? null, at: (h.created_at as Date).toISOString() })),
      };
    });
  }

  /** Write the next version, if the words differ from those in force. */
  async function write(kind: TemplateKind, template: Template, change: "saved" | "reset" | "confirmed"): Promise<Answer<{ template: TemplateView }>> {
    const actor = await deps.actor();
    // The words that go out in the client's name are the client's to change, and nobody else's.
    if (!mayApprove(actor)) return { status: 403, reason: "not_permitted" };
    const problems = validateTemplate(kind, template);
    if (problems.length > 0) return { status: 422, reason: problems.join("; ") };
    const now = deps.clock();
    try {
      const done = await tx(async (t): Promise<Answer<{ template: TemplateView }>> => {
        const floor = await propertyFloor(t);
        if (!floor) return { status: 404 };
        await lock(t, "property-template", floor.businessId, kind);
        const current = await storedTemplate(t, floor.businessId, kind);
        // "Confirmed" is a new version with the same words: the client saying the template is right as it stands.
        if (change === "confirmed" || !sameWords(current.template, template)) {
          // The contact line may be emptied; the table needs something to store, so an empty line is one space.
          await t.query(
            "insert into property_templates (tenant_id, business_id, kind, version, subject, body, change, changed_by, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
            [tenantId, floor.businessId, kind, current.version + 1, template.subject, template.body === "" ? " " : template.body, change, actor.memberId, now]);
          // A fixed line: which template, never its words.
          await roomEvent(t, { tenantId, businessId: floor.businessId, now, reasonCode: `template_${change}`, summary: change === "reset" ? "A template was put back to its default wording" : change === "confirmed" ? "The client confirmed a template as it stands" : "A template's wording was changed" });
        }
        return { status: 200, template: await view(t, floor.businessId, kind) };
      });
      deps.changed();
      return done;
    } catch (err) {
      if (isUniqueViolation(err)) return { status: 409, reason: "changed_by_someone_else" };
      throw err;
    }
  }

  /** The words a request carries for one kind, shaped like a template. null: not text. */
  function wordsOf(kind: TemplateKind, body: unknown): Template | null {
    const b = (body ?? {}) as { subject?: unknown; body?: unknown };
    const email = kind === "enquire" || kind === "viewing" || kind === "offer";
    if (typeof b.body !== "string" || b.body.length > 5000) return null;
    if (email ? typeof b.subject !== "string" || b.subject.length > 500 : b.subject !== undefined && b.subject !== null) return null;
    const text = b.body.replace(/\r\n/g, "\n").trim();
    return { subject: email ? (b.subject as string).trim() : null, body: text };
  }

  async function save(kind: string, body: unknown): Promise<Answer<{ template: TemplateView }>> {
    if (!isKind(kind)) return { status: 404 };
    const words = wordsOf(kind, body);
    if (!words) return { status: 422, reason: kind === "letter" || kind === "contact" ? "give the words as body (this kind has no subject)" : "give the subject and the body as text" };
    return write(kind, words, "saved");
  }

  /** The client says the template in force is right as it stands. Needed before anything made from it goes without a yes. */
  async function confirm(kind: string): Promise<Answer<{ template: TemplateView }>> {
    if (!isKind(kind) || kind === "contact" || kind === "offer") return { status: 404 };
    const stored = await tx(async (t) => {
      const floor = await propertyFloor(t);
      return floor ? storedTemplate(t, floor.businessId, kind) : null;
    });
    return stored ? write(kind, stored.template, "confirmed") : { status: 404 };
  }

  const reset = async (kind: string): Promise<Answer<{ template: TemplateView }>> => (isKind(kind) ? write(kind, DEFAULT_TEMPLATES[kind], "reset") : { status: 404 });

  /**
   * Fill a template with a made-up house, to see how it reads. The words in force, or words not saved yet when the
   * request carries them. A template that breaks a rule is not filled: what is wrong is said instead. Saves nothing.
   */
  async function preview(kind: string, body: unknown): Promise<Answer<{ preview: { subject: string | null; body: string; privacy?: string } | null; problems: string[]; note: string }>> {
    if (!isKind(kind)) return { status: 404 };
    const given = (body ?? {}) as { body?: unknown };
    const typed = given.body === undefined ? null : wordsOf(kind, body);
    if (given.body !== undefined && !typed) return { status: 422, reason: "give the words as text" };
    return tx(async (t) => {
      const floor = await propertyFloor(t);
      if (!floor) return { status: 404 as const };
      const template = typed ?? (await storedTemplate(t, floor.businessId, kind)).template;
      const problems = validateTemplate(kind, template);
      const note = "Filled with a made-up house, so you can see how it reads. Nothing here is real and nothing is sent.";
      if (problems.length > 0) return { status: 200 as const, preview: null, problems, note };
      const name = (await clientName(t)) ?? "";
      const contact = kind === "contact" ? (template.body.trim() || null) : await contactLine(t, floor.businessId);
      if (kind === "contact") return { status: 200 as const, preview: { subject: null, body: letterClosing(name, contact) }, problems, note };
      if (kind === "letter") {
        return { status: 200 as const, problems, note, preview: {
          subject: null, body: buildLetter(template, { ownerName: SAMPLE.ownerName, address: SAMPLE.address, postcode: SAMPLE.postcode, clientName: name, contact }),
          privacy: (await privacyWording(t, floor.businessId)) ?? PRIVACY_PLACEHOLDER,
        } };
      }
      const filled = buildEmail(kind as MessageKind, template, {
        address: SAMPLE.address, postcode: SAMPLE.postcode, agentName: SAMPLE.agentName, clientName: name, offerAmount: kind === "offer" ? SAMPLE.offerAmount : null,
        askingPrice: SAMPLE.askingPrice, listingUrl: SAMPLE.listingUrl, contact,
      });
      return { status: 200 as const, preview: filled, problems, note };
    });
  }

  return { list, get, save, reset, confirm, preview };
}
