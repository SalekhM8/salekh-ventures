/**
 * Which kind of tenant this runner serves, read from the environment. Plain code, read strictly: a value that is
 * not exactly one of those listed stops the start, so a typing mistake can never quietly become the other kind.
 *
 *   WH_TENANT_PROFILE   "house" (the default: the owner's own floors) or "property-client" (one client, one
 *                       Property room, the client as approver).
 *   WH_PROPERTY_DESK    "1" on the owner's OWN Property room (their sourcing desk), on a property-client service.
 *                       There is no client there: the owner is the one who decides and approves, and no
 *                       WH_CLIENT_NAME or WH_CLIENT_EMAIL is given. Unset everywhere else.
 *   WH_PROPERTY_MODE    "dry_run" (the default) or "live". In dry run nothing can be sent and no real connector
 *                       is built at all.
 *
 * A client's service is its own process with its own database (BRIEF.md section 15). It must hold nothing of the
 * owner's: `clientProfileProblems` is the check, made before the database is touched and again before the server
 * starts.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

type Env = Record<string, string | undefined>;

export type TenantProfile = "house" | "property-client";
export type PropertyMode = "dry_run" | "live";

export function profileFromEnv(env: Env): TenantProfile {
  const value = env.WH_TENANT_PROFILE;
  if (value === undefined || value === "house") return "house";
  if (value === "property-client") return "property-client";
  throw new Error("WH_TENANT_PROFILE must be house or property-client");
}

/** true on the owner's own desk: a Property room with no client, where the owner decides and approves. Read strictly. */
export function deskFromEnv(env: Env): boolean {
  const value = env.WH_PROPERTY_DESK;
  if (value === undefined || value === "") return false;
  if (value !== "1") throw new Error("WH_PROPERTY_DESK must be 1, or not set");
  if (profileFromEnv(env) !== "property-client") throw new Error("WH_PROPERTY_DESK is for a property-client service only");
  return true;
}

export function propertyModeFromEnv(env: Env): PropertyMode {
  const value = env.WH_PROPERTY_MODE;
  if (value === undefined || value === "dry_run") return "dry_run";
  if (value === "live") return "live";
  throw new Error("WH_PROPERTY_MODE must be dry_run or live");
}

/**
 * Variables that belong to the owner's own house and must never be present on a client's service: the test
 * mailbox, the keys for finding and checking businesses, the traffic key, and the switches of the Outreach room.
 * (The model keys are matched by prefix below: version one of a client's tenant makes no model call at all.)
 */
export const OWNER_ONLY_ENV = [
  "TEST_MAILBOX_ADDRESS", "TEST_MAILBOX_APP_PASSWORD", "GMAIL_OAUTH_REFRESH_TOKEN", "MAIL_TRANSPORT",
  "GOOGLE_PLACES_API_KEY", "COMPANIES_HOUSE_API_KEY", "AGENT_REACH_BIN",
  "POSTHOG_PERSONAL_API_KEY", "POSTHOG_PROJECT_ID", "POSTHOG_HOST",
  "WH_BOOTSTRAP_CONFIG", "WH_OUTREACH_SETTINGS_PATCH", "WH_OUTREACH_ENABLED_TYPES", "WH_ENQUIRY_RUNG",
  "WH_REQUEUE_UNSENT_SINCE", "WH_CLEAR_STOP", "WH_REDRAFT_CARDS_SINCE",
] as const;

/** What a client's service must be given, by name. */
const CLIENT_NEEDS = ["WH_TENANT_SLUG", "WH_TENANT_NAME", "WH_CLIENT_NAME", "WH_CLIENT_EMAIL"] as const;
/** The owner's own desk has no client: these two must not be given there. */
const DESK_NEEDS = ["WH_TENANT_SLUG", "WH_TENANT_NAME"] as const;
const DESK_MUST_NOT = ["WH_CLIENT_NAME", "WH_CLIENT_EMAIL"] as const;

/**
 * What is wrong with this environment for a client's service. Empty: nothing. Each line names variables only,
 * never a value, so it is safe to print.
 */
export function clientProfileProblems(env: Env): string[] {
  const problems: string[] = [];
  const present = [
    ...OWNER_ONLY_ENV.filter((name) => env[name] !== undefined && env[name] !== ""),
    ...Object.keys(env).filter((name) => name.startsWith("ANTHROPIC_API_KEY") && env[name]),
  ];
  if (present.length > 0) problems.push(`set on a client's service, where they must not be: ${present.sort().join(", ")}`);
  const desk = env.WH_PROPERTY_DESK === "1";
  if (env.WH_PROPERTY_DESK !== undefined && env.WH_PROPERTY_DESK !== "" && !desk) problems.push("WH_PROPERTY_DESK must be 1, or not set");
  const missing = (desk ? DESK_NEEDS : CLIENT_NEEDS).filter((name) => !env[name]?.trim());
  if (missing.length > 0) problems.push(`not set: ${missing.join(", ")}`);
  const client = desk ? DESK_MUST_NOT.filter((name) => env[name]?.trim()) : [];
  if (client.length > 0) problems.push(`set on the owner's own desk, which has no client: ${client.join(", ")}`);
  // Every call to a client's runner must say who is signed in: the owner has no approval rights there.
  if (env.WH_REQUIRE_MEMBER !== "1") problems.push("WH_REQUIRE_MEMBER must be 1 on a client's service");
  return problems;
}

/**
 * The owner's folders that must not sit beside a client's runner: the floors' own facts and notes, and the agent
 * definitions and skills (a client's runner starts no agent). The client's image (Dockerfile.client) leaves them
 * out and checks at build time; this is the same check at start, so that the wrong image cannot serve a client.
 */
export const OWNER_ONLY_FOLDERS = ["businesses", "agents", "skills"] as const;

/** Which of them are there (as folders with something in them) under the white-house root this runner was started in. */
export function ownerFoldersIn(whRoot: string): string[] {
  return OWNER_ONLY_FOLDERS.filter((name) => {
    const dir = path.join(whRoot, name);
    try {
      return existsSync(dir) && statSync(dir).isDirectory() && readdirSync(dir).length > 0;
    } catch {
      return true; // cannot be looked at: treated as there
    }
  });
}
