import { z } from "zod";
import type { Tx } from "../control/db.js";
import { canonicalJson } from "../control/hash.js";
import { addressKey, EMAIL, POSTCODE, roomEvent } from "./common.js";

/**
 * Importing the client's list of houses. The file is the one the list is printed from: a JSON list, one object
 * per house. It is checked whole before any of it is stored: one house that does not fit and nothing is imported.
 *
 *   - `price_kind` is exactly "asking" (the house is on the market) or "its value today" (it is not). Anything
 *     else is an error, not a guess.
 *   - A house is known by its address. Importing the same list again changes nothing; a later list updates the
 *     houses it names and adds the new ones. Nothing is ever deleted: a house that drops off the list stays.
 *   - The estate agent's name and email may be given in the file (`agent_name`, `agent_email`) for a house on the
 *     market. They are never looked up. Details a person typed are kept unless the file supplies its own.
 *   - An unknown field is refused: the sheet is stored as it is, so nothing unexpected is carried in with it.
 */

const money = z.number().finite().nonnegative().max(1_000_000_000);
const text = (max: number) => z.string().max(max);

const play = z.strictObject({
  name: text(100).min(1),
  value: money,
  value_note: text(300),
  months: z.number().int().positive().max(120),
  numbers: z.strictObject({ price: money, stamp_duty: money, legal: money, works: money, finance: money, selling: money, all_in: money, /** A fee on top of the price, such as an auction reservation fee. */ fees: money.optional() }),
  profit: z.number().finite(),
  max_price: money,
  break_even: money,
  tested: text(200),
  profit_at_max: z.number().finite(),
});

export const houseSchema = z.strictObject({
  /** The address as printed: "12 Example Road, AB1 2CD". */
  a: text(200).min(8),
  tier: z.number().int().min(1).max(9),
  price: money.positive(),
  price_kind: z.enum(["asking", "its value today"]),
  fa: z.number().finite().positive().nullable(),
  type: text(20).min(1),
  band: text(20).nullable(),
  worth_now: money,
  worth_note: text(300),
  plays: z.array(play).min(1).max(10),
  best: text(100).min(1),
  best_profit: z.number().finite(),
  conservation: z.boolean(),
  listed: text(60),
  a4_ext: z.boolean(),
  url: z.string().url().max(500).startsWith("https://").nullable(),
  checks: z.array(text(400)).max(30),
  street_sales: z.array(z.tuple([text(120), text(20), money])).max(60),
  comps: text(300),
  agent_name: text(120).min(1).optional(),
  agent_email: z.string().max(254).regex(EMAIL).optional(),
  /** Why the house is on the list, in the list's maker's own words: up to 10 short lines. Shown as they are. */
  why: z.array(text(400).min(1)).max(10).optional(),
  /** Two ratings out of five, when the list carries them: how likely the house is to sell, and the profit. Shown as they are. */
  sell_rating: z.number().int().min(1).max(5).optional(),
  profit_rating: z.number().int().min(1).max(5).optional(),
  /** What the photos on the selling agent's own listing show, in the list maker's words: up to 8 short lines, and one line on where and when they were seen. */
  seen: z.array(text(400).min(1)).max(8).optional(),
  seen_note: text(200).optional(),
  /** The most to pay at each level of works (light, full, heavy), when the list carries them. The person viewing picks the level they see. */
  max_at: z.array(z.strictObject({ label: text(60).min(1), per_m2: money, works: money, max_price: money })).min(1).max(5).optional(),
});

export type ListHouse = z.infer<typeof houseSchema>;
const listSchema = z.array(z.unknown()).min(1).max(2000);
const VERSION = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;

export interface ParsedHouse {
  address: string;
  postcode: string;
  key: string;
  market: "on" | "off";
  price: number;
  priceKind: "asking" | "its value today";
  listingUrl: string | null;
  agentName: string | null;
  agentEmail: string | null;
  sheet: ListHouse;
}

/** Check the whole list. `ok: false` carries what is wrong with it, in plain words, naming the house by its place in the list. */
export function parseList(body: unknown, version: unknown): { ok: true; version: string; houses: ParsedHouse[] } | { ok: false; reason: string } {
  if (typeof version !== "string" || !VERSION.test(version)) return { ok: false, reason: "the list needs a version, for example list_v1 (letters, digits, spaces, dots, dashes; at most 60 characters)" };
  const list = listSchema.safeParse(body);
  if (!list.success) return { ok: false, reason: "the list must be a JSON list of 1 to 2,000 houses" };
  const houses: ParsedHouse[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of list.data.entries()) {
    const where = `house ${index + 1}`;
    const kind = (raw as { price_kind?: unknown } | null)?.price_kind;
    if (kind !== "asking" && kind !== "its value today") return { ok: false, reason: `${where}: price_kind must be exactly "asking" or "its value today"` };
    const parsed = houseSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const unknown = issue?.code === "unrecognized_keys" ? ` (${(issue as { keys?: string[] }).keys?.slice(0, 3).join(", ")})` : "";
      return { ok: false, reason: `${where}: ${issue?.path.length ? `${issue.path.join(".")}: ` : ""}${issue?.message ?? "does not fit"}${unknown}` };
    }
    const house = parsed.data;
    const cut = house.a.lastIndexOf(",");
    const address = cut > 0 ? house.a.slice(0, cut).trim().replace(/\s+/g, " ") : "";
    const postcode = cut > 0 ? house.a.slice(cut + 1).trim().toUpperCase().replace(/\s+/g, " ") : "";
    if (address.length < 3 || !POSTCODE.test(postcode)) return { ok: false, reason: `${where}: the address must end with a comma and a postcode` };
    const price = Math.round(house.price);
    if (price !== house.price) return { ok: false, reason: `${where}: the price must be a whole number of pounds` };
    const market = house.price_kind === "asking" ? "on" : "off";
    // A house that is not on the market has no listing and no agent to write to.
    if (market === "off" && (house.url !== null || house.agent_name !== undefined || house.agent_email !== undefined)) return { ok: false, reason: `${where}: a house that is not on the market cannot have a listing link or an estate agent` };
    if ((house.agent_name === undefined) !== (house.agent_email === undefined)) return { ok: false, reason: `${where}: give the agent's name and email together, or neither` };
    const key = addressKey(address, postcode);
    if (seen.has(key)) return { ok: false, reason: `${where}: the same address is in the list twice` };
    seen.add(key);
    houses.push({ address, postcode, key, market, price, priceKind: house.price_kind, listingUrl: house.url, agentName: house.agent_name ?? null, agentEmail: house.agent_email ?? null, sheet: house });
  }
  return { ok: true, version, houses };
}

export interface ImportCounts { total: number; added: number; changed: number; unchanged: number; onMarket: number; offMarket: number }

/** Store a checked list: add the new houses, update those that changed, leave the rest. Never deletes. */
export async function storeList(tx: Tx, input: { tenantId: string; businessId: string; version: string; houses: ParsedHouse[]; now: Date; added?: string[] }): Promise<ImportCounts> {
  const counts: ImportCounts = { total: input.houses.length, added: 0, changed: 0, unchanged: 0, onMarket: 0, offMarket: 0 };
  for (const [position, h] of input.houses.entries()) {
    counts[h.market === "on" ? "onMarket" : "offMarket"] += 1;
    const old = (await tx.query("select * from properties where business_id = $1 and address_key = $2 for update", [input.businessId, h.key])).rows[0];
    if (!old) {
      const made = await tx.query(
        `insert into properties (tenant_id, business_id, address, postcode, address_key, market, price, price_kind, sheet, listing_url, agent_name, agent_email, agent_source, list_version, list_position, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $16, $15, $15) returning property_id`,
        [input.tenantId, input.businessId, h.address, h.postcode, h.key, h.market, h.price, h.priceKind, JSON.stringify(h.sheet), h.listingUrl,
         h.agentName, h.agentEmail, h.agentEmail ? "import" : null, input.version, input.now, position]);
      counts.added += 1;
      // The ids of the houses that are new, for whoever asked (never in an event, never in the answer).
      input.added?.push(made.rows[0].property_id as string);
      continue;
    }
    // The agent: the file's own, when it gives one. Otherwise whatever a person typed stays, unless the house has left the market.
    const agent = h.agentEmail ? { name: h.agentName, email: h.agentEmail, source: "import" }
      : h.market === "off" ? { name: null, email: null, source: null }
      : { name: old.agent_name ?? null, email: old.agent_email ?? null, source: old.agent_source ?? null };
    const same = old.market === h.market && Number(old.price) === h.price && old.price_kind === h.priceKind && (old.listing_url ?? null) === h.listingUrl
      && canonicalJson(old.sheet) === canonicalJson(h.sheet) && (old.agent_name ?? null) === agent.name && (old.agent_email ?? null) === agent.email;
    if (same) {
      // Its place in the list is kept up to date without counting as a change to the house.
      if (Number(old.list_position) !== position) await tx.query("update properties set list_position = $2 where property_id = $1", [old.property_id, position]);
      counts.unchanged += 1;
      continue;
    }
    await tx.query(
      `update properties set market = $2, price = $3, price_kind = $4, sheet = $5::jsonb, listing_url = $6, agent_name = $7, agent_email = $8, agent_source = $9, list_version = $10, updated_at = $11, list_position = $12
        where property_id = $1`,
      [old.property_id, h.market, h.price, h.priceKind, JSON.stringify(h.sheet), h.listingUrl, agent.name, agent.email, agent.source, input.version, input.now, position]);
    counts.changed += 1;
  }
  // Counts only: no address is ever in an event.
  await roomEvent(tx, { tenantId: input.tenantId, businessId: input.businessId, reasonCode: "list_imported", summary: `A list of ${counts.total} houses was imported`, now: input.now, payload: { ...counts } });
  return counts;
}
