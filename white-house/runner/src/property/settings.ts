import { z } from "zod";
import { lock, type Tx } from "../control/db.js";

/**
 * The client's own settings for their room: what may go without asking, for which houses and after how long a
 * wait; their own limits; and which emails they are sent. Versioned and append only (`property_settings`): the
 * settings in force are the highest version, and every earlier one is kept with who changed it.
 *
 * AN OFFER HAS NO SWITCH. The shape below has no place for one: a request that names it is refused.
 */

export const AUTO_KINDS = ["enquire", "viewing", "letter"] as const;
export type AutoKind = (typeof AUTO_KINDS)[number];

export interface AutoSwitch {
  on: boolean;
  /** When it was last switched on. Nothing drafted before this ever goes without a yes. */
  since: string | null;
  /** The member who switched it on: what goes without asking goes on their standing instruction. */
  by: string | null;
}

export interface Settings {
  auto: Record<AutoKind, AutoSwitch>;
  /** Which houses: a new house is drafted for only when it matches. */
  rules: { minProfitRating: number | null; areas: string[] };
  /** Minutes between drafting and sending, in which the client can stop it. */
  waitMinutes: number;
  /** The client's own limits. null: not set. */
  limits: { agentEmailsPerDay: number | null; lettersPerDay: number | null; moneyPencePerMonth: number | null };
  notify: { newHouses: boolean; waiting: boolean; waitingHours: number; autoSends: boolean; weekly: boolean };
}

const OFF: AutoSwitch = { on: false, since: null, by: null };
/** Everything that sends is off until the client turns it on. The four emails to the client are on. */
export const DEFAULT_SETTINGS: Settings = {
  auto: { enquire: OFF, viewing: OFF, letter: OFF },
  rules: { minProfitRating: null, areas: [] },
  waitMinutes: 30,
  limits: { agentEmailsPerDay: null, lettersPerDay: null, moneyPencePerMonth: null },
  notify: { newHouses: true, waiting: true, waitingHours: 4, autoSends: true, weekly: true },
};
export const MIN_WAIT_MINUTES = 5;
export const MAX_WAIT_MINUTES = 24 * 60;

/** The outward half of a postcode ("ZZ1"), as an area is written. */
const AREA = /^[A-Z]{1,2}\d[A-Z\d]?$/;
const count = z.number().int().min(1).max(500).nullable();

/** What a request to change the settings may carry. Strict throughout: an unknown key (an offer's, say) is refused. */
export const settingsPatch = z.strictObject({
  auto: z.strictObject({ enquire: z.boolean(), viewing: z.boolean(), letter: z.boolean() }).partial(),
  rules: z.strictObject({
    minProfitRating: z.number().int().min(1).max(5).nullable(),
    areas: z.array(z.string().trim().toUpperCase().regex(AREA, "an area is the first half of a postcode, for example ZZ1")).max(60),
  }).partial(),
  waitMinutes: z.number().int().min(MIN_WAIT_MINUTES).max(MAX_WAIT_MINUTES),
  limits: z.strictObject({ agentEmailsPerDay: count, lettersPerDay: count, moneyPencePerMonth: z.number().int().min(1).max(100_000_00).nullable() }).partial(),
  notify: z.strictObject({ newHouses: z.boolean(), waiting: z.boolean(), waitingHours: z.number().int().min(1).max(72), autoSends: z.boolean(), weekly: z.boolean() }).partial(),
}).partial();
export type SettingsPatch = z.infer<typeof settingsPatch>;

/** The stored value, made whole: anything missing takes its default, so an older version still reads. */
function whole(value: unknown): Settings {
  const v = (value ?? {}) as Partial<Settings>;
  const auto = (k: AutoKind): AutoSwitch => {
    const a = (v.auto as Partial<Record<AutoKind, Partial<AutoSwitch>>> | undefined)?.[k];
    return a?.on === true && typeof a.since === "string" && typeof a.by === "string" ? { on: true, since: a.since, by: a.by } : OFF;
  };
  return {
    auto: { enquire: auto("enquire"), viewing: auto("viewing"), letter: auto("letter") },
    rules: { ...DEFAULT_SETTINGS.rules, ...(v.rules ?? {}) },
    waitMinutes: typeof v.waitMinutes === "number" ? v.waitMinutes : DEFAULT_SETTINGS.waitMinutes,
    limits: { ...DEFAULT_SETTINGS.limits, ...(v.limits ?? {}) },
    notify: { ...DEFAULT_SETTINGS.notify, ...(v.notify ?? {}) },
  };
}

export async function readSettings(tx: Tx, businessId: string): Promise<{ version: number; settings: Settings; at: Date | null }> {
  const row = (await tx.query("select version, value, created_at from property_settings where business_id = $1 order by version desc limit 1", [businessId])).rows[0];
  return row ? { version: Number(row.version), settings: whole(row.value), at: row.created_at as Date } : { version: 0, settings: whole(null), at: null };
}

/** Append the next version. `memberId` null: the system switched something off, and `reason` says why. */
export async function writeSettings(tx: Tx, input: { tenantId: string; businessId: string; settings: Settings; memberId: string | null; reason: string | null; now: Date }): Promise<number> {
  await lock(tx, "property-settings", input.businessId);
  const version = (await readSettings(tx, input.businessId)).version + 1;
  await tx.query(
    "insert into property_settings (tenant_id, business_id, version, value, changed_by, reason, created_at) values ($1, $2, $3, $4::jsonb, $5, $6, $7)",
    [input.tenantId, input.businessId, version, JSON.stringify(input.settings), input.memberId, input.reason, input.now]);
  return version;
}

/** The settings with a patch laid over them. The switches are handled by the caller: turning one on has conditions. */
export function merge(current: Settings, patch: SettingsPatch): Settings {
  return {
    auto: current.auto,
    rules: { ...current.rules, ...(patch.rules ?? {}), ...(patch.rules?.areas ? { areas: [...new Set(patch.rules.areas)].sort() } : {}) },
    waitMinutes: patch.waitMinutes ?? current.waitMinutes,
    limits: { ...current.limits, ...(patch.limits ?? {}) },
    notify: { ...current.notify, ...(patch.notify ?? {}) },
  };
}

/** Does this house match the client's rules? A house with no profit rating matches no minimum. */
export function matchesRules(rules: Settings["rules"], house: { postcode: string; sheet: unknown }): boolean {
  if (rules.minProfitRating === null) return false;
  const rating = (house.sheet as { profit_rating?: unknown } | null)?.profit_rating;
  if (typeof rating !== "number" || rating < rules.minProfitRating) return false;
  if (rules.areas.length === 0) return true;
  const outward = house.postcode.trim().toUpperCase().replace(/\s*\d[A-Z]{2}$/, "");
  return rules.areas.includes(outward);
}
