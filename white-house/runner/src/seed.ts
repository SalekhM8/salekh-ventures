import { pathToFileURL } from "node:url";
import pg from "pg";
import { propertyActions } from "./control/action-types.js";
import { ENGLISH_PLACES, parseOutreachSettings, toStoredForm } from "./outreach/settings.js";
import { deskFromEnv, profileFromEnv, type TenantProfile } from "./profile.js";

/**
 * Seed tenant one: the tenant, its owner, the four floors with their launch
 * departments, a default daily budget per room, and which rooms have a live
 * agent. Safe to run again: it only adds what is missing and never changes
 * what is already there.
 *
 * Run as the owner of the database, like the migrations:
 *
 *   DATABASE_URL=... WH_OWNER_NAME=... WH_OWNER_EMAIL=... npm run seed
 *
 * What it does NOT set, on purpose:
 *   - rungs: no row means rung 1 (recommend only) for every action type;
 *   - caps: with no cap an action that needs one is refused, the safe default;
 *   - targets: none have been given, and none are invented.
 */

/** BRIEF.md section 4, plus the new Research type on two floors. */
const FLOORS = [
  { slug: "roots", name: "ROOTS", departments: ["data", "ads", "creative"] },
  { slug: "mastore", name: "Mastore HQ", departments: ["data", "ads", "creative", "customer-relations", "engineering", "research"] },
  { slug: "twilight", name: "Twilight Pharmacy", departments: ["creative", "data"] },
  { slug: "salekh-ventures", name: "Salekh Ventures", departments: ["data", "creative", "customer-relations", "engineering", "research", "outreach"] },
] as const;

/** Rooms whose agent is built. Everything else is a room with nobody in it yet. */
const LIVE_ROOMS: ReadonlyArray<readonly [string, string]> = [
  ["salekh-ventures", "data"],
  ["salekh-ventures", "research"],
  ["mastore", "research"],
  ["salekh-ventures", "outreach"],
];

/**
 * DEFAULT daily budgets in pounds, for Salekh to adjust. Each is the monthly
 * estimate in BRIEF.md section 14 divided by the number of floors that have
 * that department at launch and by 30 days, rounded up to a penny. They are
 * estimates of estimates: replace them after a week of real runs.
 */
const MONTHLY_GBP = { chief: 53, customerRelations: 53 + 1, ads: 19, engineering: 18, creative: 14, data: 10, rootsCompliance: 5 };
const perDay = (monthly: number, floors: number): number => Math.ceil((monthly / floors / 30) * 100) / 100;
const floorsWith = (department: string): number => FLOORS.filter((f) => (f.departments as readonly string[]).includes(department)).length;

function defaultBudget(floor: string, department: string): { daily_limit_gbp: number; default: true; basis: string } {
  const from14 = (monthly: number, label: string) => ({
    daily_limit_gbp: perDay(monthly, floorsWith(department)),
    default: true as const,
    basis: `BRIEF.md section 14: ${label} at £${monthly} a month, across ${floorsWith(department)} floors, over 30 days`,
  });
  switch (department) {
    case "data": return from14(MONTHLY_GBP.data, "Data");
    case "ads": return from14(MONTHLY_GBP.ads, "Ads");
    case "engineering": return from14(MONTHLY_GBP.engineering, "Engineering");
    case "customer-relations": return from14(MONTHLY_GBP.customerRelations, "Customer Relations drafts and sorting");
    case "creative": {
      const base = from14(MONTHLY_GBP.creative, "Creative");
      if (floor !== "roots") return base;
      // The ROOTS compliance pre check is a Creative cost on that floor only.
      const withCheck = Math.ceil((MONTHLY_GBP.creative / floorsWith("creative") / 30 + MONTHLY_GBP.rootsCompliance / 30) * 100) / 100;
      return { ...base, daily_limit_gbp: withCheck, basis: `${base.basis}, plus the ROOTS compliance pre check at £${MONTHLY_GBP.rootsCompliance} a month` };
    }
    case "outreach":
      // PLACEHOLDER. Outreach is not in section 14 and its cost has not been measured. Chosen only so that a
      // first run of 50 businesses can finish: replace it with the real figure after that run.
      return { daily_limit_gbp: 2, default: true, basis: "PLACEHOLDER: not in BRIEF.md section 14 and not yet measured. Replace after the first real run" };
    default:
      // Research has no line in section 14. This is a PLACEHOLDER equal to Creative's, not an estimate.
      return {
        daily_limit_gbp: perDay(MONTHLY_GBP.creative, floorsWith("creative")),
        default: true,
        basis: "PLACEHOLDER: no line for this department in BRIEF.md section 14. Set to the Creative figure until Salekh gives one",
      };
  }
}

export interface SeedInput {
  connectionString: string;
  tenantSlug: string;
  tenantName: string;
  ownerName?: string;
  ownerEmail?: string;
  /** The tenant's id, when it must match one that already exists somewhere else (the server and a developer's machine). */
  tenantId?: string;
  /**
   * Configuration carried over from another database, used in place of the defaults below where it has a value.
   * Like every default here it is only ever ADDED: a key that is already set is left alone.
   */
  carried?: CarriedConfig;
  /**
   * "house" (the default): the owner's own floors, exactly as before. "property-client": one client's tenant, with
   * one floor, one Property room, the client as the approver and the owner with no approval rights.
   */
  profile?: TenantProfile;
  /** The client, for the property-client profile. A real person: from the environment, never from this file. */
  clientName?: string;
  clientEmail?: string;
  /**
   * The owner's own desk: a property-client tenant with NO client. The owner is the one who decides and approves
   * there (their member row may approve), and no approver is made.
   */
  desk?: boolean;
}

/** A client's one floor: `<tenant slug>-property`, with one room. */
export const propertyFloorSlug = (tenantSlug: string): string => `${tenantSlug}-property`;
export const PROPERTY_DEPARTMENT = "property";
/** Agent emails a day, from the plan the owner was given (a count, not money). For the owner and the client to adjust. */
export const SEED_AGENT_EMAILS_PER_DAY = 5;
/** PLACEHOLDER: letters a day (a count, not money). Nothing is posted until a post provider is connected. */
export const SEED_LETTERS_PER_DAY = 5;
const LOOKS_LIKE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface CarriedConfig {
  /** `business` is a floor's slug, or null for the whole house. */
  config: { business: string | null; kind: string; key: string; value: unknown }[];
  suppressions: { business: string | null; kind: string; value_key: string; reason: string; source: string }[];
}
const CARRIED_REASON = "carried over from the development database at first boot";

const REASON = "seed default, for Salekh to adjust";

export async function seed(input: SeedInput): Promise<{ tenantId: string; tenantSlug: string }> {
  // The owner is a real person. Their name and email come from the environment, never from this file.
  if (!input.ownerName?.trim()) throw new Error("WH_OWNER_NAME is not set. The seed does not invent an owner.");
  if (!input.ownerEmail?.trim()) throw new Error("WH_OWNER_EMAIL is not set. The seed does not invent an owner.");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(input.tenantSlug)) throw new Error("the tenant slug must be lower case letters, digits and hyphens");
  const profile = input.profile ?? "house";
  if (profile !== "house" && profile !== "property-client") throw new Error("the tenant profile must be house or property-client");
  const desk = input.desk === true;
  if (desk && profile !== "property-client") throw new Error("the owner's own desk is a property-client tenant");
  if (desk && (input.clientName?.trim() || input.clientEmail?.trim())) throw new Error("the owner's own desk has no client: give no client name or email");
  if (profile === "property-client" && !desk) {
    // The client is a real person too, and is the one who approves. Nobody is invented.
    if (!input.clientName?.trim()) throw new Error("WH_CLIENT_NAME is not set. The seed does not invent a client.");
    if (!input.clientEmail?.trim() || !LOOKS_LIKE_EMAIL.test(input.clientEmail.trim())) throw new Error("WH_CLIENT_EMAIL is not set, or is not an email address. The seed does not invent a client.");
    if (input.clientEmail.trim().toLowerCase() === input.ownerEmail.trim().toLowerCase()) throw new Error("the client and the owner are the same person here: on a client's tenant the owner has no approval rights, so the client must be someone else");
  }

  const client = new pg.Client({ connectionString: input.connectionString });
  await client.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hashtextextended('white-house-seed', 0))");
    if (input.tenantId) await client.query("insert into tenants (tenant_id, name, slug) values ($1, $2, $3) on conflict do nothing", [input.tenantId, input.tenantName, input.tenantSlug]);
    else await client.query("insert into tenants (name, slug) values ($1, $2) on conflict (slug) do nothing", [input.tenantName, input.tenantSlug]);
    const found = (await client.query("select tenant_id from tenants where slug = $1", [input.tenantSlug])).rows[0];
    if (!found) throw new Error("the tenant id given is already used by a tenant with another slug");
    const tenantId = found.tenant_id as string;
    if (input.tenantId && tenantId !== input.tenantId) throw new Error("a tenant with this slug already exists under another id");

    // A tenant is one kind or the other for good: a house is never turned into a client's, nor a client's into a house.
    const existing = (await client.query("select slug, departments from businesses where tenant_id = $1", [tenantId])).rows;
    const clientFloor = propertyFloorSlug(input.tenantSlug);
    if (profile === "property-client" && existing.some((f) => f.slug !== clientFloor)) throw new Error("this tenant is already set up as a house: it cannot be turned into a client's tenant");
    if (profile === "house" && existing.some((f) => (f.departments as string[]).includes(PROPERTY_DEPARTMENT))) throw new Error("this tenant is already set up for a client: it cannot be turned into a house");

    const owner = await client.query("select 1 from members where tenant_id = $1 and role = 'owner' limit 1", [tenantId]);
    if (owner.rows.length === 0) {
      // On a client's tenant the owner can see everything, change settings and stop everything, and approves nothing.
      // On the owner's own desk there is no client: the owner approves, as in their own house.
      await client.query(
        "insert into members (tenant_id, display_name, email, role, may_approve) values ($1, $2, $3, 'owner', $4)",
        [tenantId, input.ownerName.trim(), input.ownerEmail.trim(), profile === "house" || desk],
      );
    }
    if (profile === "property-client") {
      await seedPropertyClient(client, tenantId, input);
      await client.query("commit");
      return { tenantId, tenantSlug: input.tenantSlug };
    }

    const carriedFor = (slug: string | null, kind: string, key: string) => input.carried?.config.find((c) => c.business === slug && c.kind === kind && c.key === key);
    const slugOf = new Map<string | null, string | null>([[null, null]]);
    const addConfig = async (businessId: string | null, kind: string, key: string, fallback: unknown) => {
      const carried = carriedFor(slugOf.get(businessId) ?? null, kind, key);
      const value = carried ? carried.value : fallback;
      const exists = await client.query(
        "select 1 from config_versions where tenant_id = $1 and business_id is not distinct from $2 and kind = $3 and key = $4 limit 1",
        [tenantId, businessId, kind, key],
      );
      if (exists.rows.length > 0) return; // already set, perhaps changed since: leave it alone
      await client.query(
        `insert into config_versions (tenant_id, business_id, kind, key, value, version, changed_by_kind, reason)
         values ($1, $2, $3, $4, $5::jsonb, 1, 'system', $6)`,
        [tenantId, businessId, kind, key, JSON.stringify(value), carried ? CARRIED_REASON : REASON],
      );
    };

    for (const floor of FLOORS) {
      await client.query(
        "insert into businesses (tenant_id, slug, name, departments) values ($1, $2, $3, $4) on conflict (tenant_id, slug) do nothing",
        [tenantId, floor.slug, floor.name, floor.departments],
      );
      const row = (await client.query("select business_id, departments from businesses where tenant_id = $1 and slug = $2", [tenantId, floor.slug])).rows[0];
      slugOf.set(row.business_id as string, floor.slug);
      const missing = floor.departments.filter((d) => !(row.departments as string[]).includes(d));
      if (missing.length > 0) {
        await client.query("update businesses set departments = departments || $2::text[] where business_id = $1", [row.business_id, missing]);
      }
      for (const department of floor.departments) {
        await addConfig(row.business_id, "budget", department, defaultBudget(floor.slug, department));
        // The first target, from Salekh's prospecting brief. Everything else takes the defaults in code.
        // The kinds of business, the places and everything else take the defaults in code (outreach/settings.ts) and
        // are written out in full here, so that what is in force can be read and edited in one place.
        if (department === "outreach") await addConfig(row.business_id, "setting", "outreach", toStoredForm(parseOutreachSettings({ area: "England", find_per_run: 50, areas: [...ENGLISH_PLACES], areas_per_run: 8 })));
        if (department === "outreach") {
          // Test enquiries by email: an allowance of 30 a day (a count, not money), and rung 2, so that every one
          // needs Salekh's yes. The action's ceiling in code is rung 3. 
          await addConfig(row.business_id, "cap", "enquiries_per_day", { limit: 30 });
          await addConfig(row.business_id, "rung", "enquiry.send_email", { rung: 2 });
          // Follow-up emails after a call, from the owner's mailbox: 20 a day, and rung 2 (each needs his yes) until he
          // ticks "send without asking". The ceiling in code is rung 3.
          await addConfig(row.business_id, "cap", "followups_per_day", { limit: 20 });
          await addConfig(row.business_id, "rung", "followup.send_email", { rung: 2 });
        }
        if (LIVE_ROOMS.some(([f, d]) => f === floor.slug && d === department)) {
          // Outreach runs itself each morning (Salekh's brief: a shortlist by 9am). Every other room runs on request.
          await addConfig(row.business_id, "schedule", department, department === "outreach" ? { live: true, runs: "daily", daily_at: "08:00" } : { live: true, runs: "on request" });
        }
      }
    }
    // The Chief of Staff is one for the whole house, so its budget has no floor. (It has no agent yet.)
    await addConfig(null, "budget", "chief-of-staff", {
      daily_limit_gbp: perDay(MONTHLY_GBP.chief, 1),
      default: true,
      basis: `BRIEF.md section 14: Chief of Staff at £${MONTHLY_GBP.chief} a month, over 30 days`,
    });

    // Whatever else was carried over and has no default above (a rung on another action, a cap, another room's setting).
    const idOf = new Map<string | null, string | null>([...slugOf].map(([id, slug]) => [slug, id]));
    for (const c of input.carried?.config ?? []) {
      if (c.business !== null && !idOf.has(c.business)) continue; // a floor this house does not have
      await addConfig(idOf.get(c.business) ?? null, c.kind, c.key, c.value);
    }
    for (const sup of input.carried?.suppressions ?? []) {
      if (sup.business !== null && !idOf.has(sup.business)) continue;
      await client.query(
        "insert into suppressions (tenant_id, business_id, kind, value_key, reason, source) values ($1, $2, $3, $4, $5, $6) on conflict (tenant_id, kind, value_key) do nothing",
        [tenantId, idOf.get(sup.business) ?? null, sup.kind, sup.value_key, sup.reason, sup.source],
      );
    }

    await client.query("commit");
    return { tenantId, tenantSlug: input.tenantSlug };
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    await client.end();
  }
}

/**
 * A client's tenant: the client as approver, one floor with one Property room, rung 2 for its three actions, an
 * allowance for emails and letters, and the weekly summary's time. No outreach settings, no agent and no model.
 * Like the rest of the seed it only adds what is missing.
 */
async function seedPropertyClient(client: pg.Client, tenantId: string, input: SeedInput): Promise<void> {
  // The owner's own desk has no client: nobody is added.
  if (input.desk !== true) {
    const email = (input.clientEmail as string).trim();
    const known = await client.query("select 1 from members where tenant_id = $1 and lower(email) = lower($2) limit 1", [tenantId, email]);
    if (known.rows.length === 0) {
      await client.query(
        "insert into members (tenant_id, display_name, email, role, may_approve) values ($1, $2, $3, 'approver', true)",
        [tenantId, (input.clientName as string).trim(), email],
      );
    }
  }
  const slug = propertyFloorSlug(input.tenantSlug);
  await client.query(
    "insert into businesses (tenant_id, slug, name, departments) values ($1, $2, 'Property', $3) on conflict (tenant_id, slug) do nothing",
    [tenantId, slug, [PROPERTY_DEPARTMENT]],
  );
  const businessId = (await client.query("select business_id from businesses where tenant_id = $1 and slug = $2", [tenantId, slug])).rows[0].business_id as string;
  const add = async (kind: string, key: string, value: unknown) => {
    const exists = await client.query("select 1 from config_versions where tenant_id = $1 and business_id = $2 and kind = $3 and key = $4 limit 1", [tenantId, businessId, kind, key]);
    if (exists.rows.length > 0) return; // already set, perhaps changed since: leave it alone
    await client.query(
      `insert into config_versions (tenant_id, business_id, kind, key, value, version, changed_by_kind, reason)
       values ($1, $2, $3, $4, $5::jsonb, 1, 'system', 'seed default for a client, for the owner and the client to adjust')`,
      [tenantId, businessId, kind, key, JSON.stringify(value)],
    );
  };
  // Every email, letter and title needs the client's yes. The ceiling in code is rung 2 as well.
  for (const type of propertyActions) await add("rung", type.name, { rung: 2 });
  await add("cap", "agent_emails_per_day", { limit: SEED_AGENT_EMAILS_PER_DAY });
  await add("cap", "letters_per_day", { limit: SEED_LETTERS_PER_DAY });
  // No cap for `title_pence_per_day`: a money limit is not invented. Until the owner sets one, buying a title is refused.
  // The room makes no model call, so nothing is ever spent against this. The gateway will not act for a room with no budget.
  await add("budget", PROPERTY_DEPARTMENT, { daily_limit_gbp: 1, default: true, basis: "PLACEHOLDER: this room makes no model call, so nothing is spent against it. The gateway needs a figure to be set before it will act" });
  // The weekly summary: Fridays at 08:00 in the tenant's time zone. Plain code, no model.
  await add("schedule", PROPERTY_DEPARTMENT, { live: true, runs: "weekly", daily_at: "08:00", days: [5] });
}

/** The name of the environment variable that holds a tenant's model API key. */
export function apiKeyEnvName(tenantSlug: string): string {
  return `ANTHROPIC_API_KEY_${tenantSlug.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error("DATABASE_URL is not set.");
    process.exit(1);
  }
  seed({
    connectionString,
    tenantSlug: process.env.WH_TENANT_SLUG ?? "salekh",
    tenantName: process.env.WH_TENANT_NAME ?? "Salekh",
    ownerName: process.env.WH_OWNER_NAME,
    ownerEmail: process.env.WH_OWNER_EMAIL,
    profile: profileFromEnv(process.env),
    clientName: process.env.WH_CLIENT_NAME,
    clientEmail: process.env.WH_CLIENT_EMAIL,
    ...(deskFromEnv(process.env) ? { desk: true } : {}),
  })
    .then(({ tenantId, tenantSlug }) => {
      console.log(`Seeded tenant "${tenantSlug}".`);
      console.log(`WH_TENANT_ID=${tenantId}`);
      console.log(`The model key for this tenant is read from ${apiKeyEnvName(tenantSlug)}.`);
    })
    .catch((err: unknown) => {
      console.error((err as Error).message);
      process.exit(1);
    });
}
