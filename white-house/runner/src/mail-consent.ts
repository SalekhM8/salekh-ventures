import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { GMAIL_CLIENT_SCOPES } from "./control/connectors/gmail-api.js";
import { GRAPH_SCOPES, microsoftTokenUrl } from "./control/connectors/graph-mail.js";
import { writeEnvValue } from "./gmail-authorise.js";

/**
 * npm run mail-consent -- begin google|microsoft
 * npm run mail-consent -- finish "<the address the client's browser landed on>"
 *
 * Letting the runner send from a CLIENT's own mailbox, without anyone ever handling the client's password.
 * Run on the owner's machine. The client does one thing, in their own browser, on the provider's own page.
 *
 *   begin    makes a one-off request and prints an address at the provider (Google or Microsoft). The owner sends
 *            that address to the client. The secret half of the request (the PKCE verifier) is kept here, in
 *            .mail-consent.json, readable by this user only. It is not in the address and never leaves this machine.
 *   client   opens the address, signs in to their own mailbox with the provider as they always do, reads what is
 *            asked for, and says yes. Their browser is then sent to an address on "localhost", where nothing is
 *            listening, so it shows "cannot connect". That is expected. They copy the whole address from the
 *            address bar and send it back.
 *   finish   checks the address is the answer to the request that is waiting, exchanges it with the provider
 *            (with the verifier, and the app's secret where it has one), checks no more was granted than was asked
 *            for, and writes the refresh token into .env.railway WITHOUT PRINTING IT.
 *
 * What comes back from the client is useless to anyone else: without the verifier kept here it cannot be exchanged.
 *
 * Needs, from the environment or runner/.env: for google, OWNER_GMAIL_OAUTH_CLIENT_ID and _SECRET (or
 * GMAIL_OAUTH_CLIENT_ID and _SECRET); for microsoft, MS_OAUTH_CLIENT_ID, and MS_OAUTH_TENANT and
 * MS_OAUTH_CLIENT_SECRET if the app has them. See DEPLOY.md for the provider's side.
 */

export type Provider = "google" | "microsoft";
export interface Pending { provider: Provider; state: string; verifier: string; redirectUri: string; createdAt: number }
export interface AppCredentials { clientId: string; clientSecret?: string | undefined; tenant?: string | undefined }

/** An hour to finish what was begun. */
const PENDING_LIFE_MS = 60 * 60_000;
// Nothing listens on these on the client's machine. Google's desktop clients take a loopback address; Microsoft's take http://localhost.
const REDIRECT: Record<Provider, string> = { google: "http://127.0.0.1:53682/", microsoft: "http://localhost:53682/" };
const SCOPES: Record<Provider, readonly string[]> = { google: GMAIL_CLIENT_SCOPES, microsoft: GRAPH_SCOPES };
const VARIABLE: Record<Provider, string> = { google: "OWNER_GMAIL_OAUTH_REFRESH_TOKEN", microsoft: "MS_OAUTH_REFRESH_TOKEN" };

/**
 * What each provider's consent screen will tell the client, for the owner to pass on beforehand.
 * NOT VERIFIED: written from each provider's documentation as I know it, not read off a real screen. `verified`
 * stays false until someone has done it once and corrected the wording here.
 */
export const CONSENT_SCREENS: Record<Provider, { asks: string[]; alsoShown: string[]; cannot: string[]; verified: boolean }> = {
  google: {
    asks: [
      "Send email on your behalf",
      "View your email message metadata such as labels and headers, but not the email body",
    ],
    alsoShown: [
      "The name of the app and the address of whoever made it.",
      "While the app is unverified by Google: a warning page first (\"Google hasn't verified this app\"), with a small link to continue.",
    ],
    cannot: ["Read the words of any email.", "Search the mailbox.", "Delete or change anything."],
    verified: false,
  },
  microsoft: {
    asks: [
      "Send mail as you",
      "Read your basic mail (see that a message exists, without its body or attachments)",
      "Maintain access to data you have given it access to",
    ],
    alsoShown: [
      "The name of the app and whether its publisher is verified.",
      "In an organisation that does not let people consent for themselves: a page saying an administrator's approval is needed.",
    ],
    cannot: ["Read the words or attachments of any email.", "Delete or change anything."],
    verified: false,
  },
};

const tenantOf = (app: AppCredentials) => app.tenant || "common";

/** Begin: the address to send the client, and what must be kept here until they answer. */
export function beginConsent(provider: Provider, app: AppCredentials): { url: string; pending: Pending } {
  if (provider !== "google" && provider !== "microsoft") throw new Error("the provider must be google or microsoft");
  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const redirectUri = REDIRECT[provider];
  const common = { client_id: app.clientId, redirect_uri: redirectUri, response_type: "code", scope: SCOPES[provider].join(" "), state, code_challenge: challenge, code_challenge_method: "S256" };
  const url = provider === "google"
    // offline + consent: Google then issues a refresh token, which is what the server needs.
    ? `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ ...common, access_type: "offline", prompt: "consent" })}`
    : `https://login.microsoftonline.com/${tenantOf(app)}/oauth2/v2.0/authorize?${new URLSearchParams({ ...common, response_mode: "query", prompt: "select_account" })}`;
  return { url, pending: { provider, state, verifier, redirectUri, createdAt: Date.now() } };
}

/** The code in the address the client sent back, if it is the answer to the request that is waiting. Throws in plain words otherwise. */
export function readLanding(landing: string, pending: Pending): { code: string } {
  if (Date.now() - pending.createdAt > PENDING_LIFE_MS) throw new Error("that request was begun too long ago: begin again and send the client the new address");
  let url: URL;
  try {
    url = new URL(landing.trim());
  } catch {
    throw new Error("that is not an address: paste the whole address from the client's address bar");
  }
  if (url.searchParams.get("state") !== pending.state) throw new Error("this is not the answer to the request that is waiting. Nothing was done.");
  const code = url.searchParams.get("code");
  if (!code) throw new Error(`permission was not given (${(url.searchParams.get("error") ?? "no code").replace(/[^a-z_]/gi, "").slice(0, 40)}). Nothing was written.`);
  return { code };
}

/** Finish: exchange the code, on this side, with the half that never left. Returns the refresh token and the variable it belongs in. */
export async function finishConsent(pending: Pending, landing: string, app: AppCredentials, doFetch: typeof fetch = fetch): Promise<{ refreshToken: string; variable: string }> {
  const { code } = readLanding(landing, pending);
  const res = await doFetch(pending.provider === "google" ? "https://oauth2.googleapis.com/token" : microsoftTokenUrl(tenantOf(app)), {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code, client_id: app.clientId, redirect_uri: pending.redirectUri, code_verifier: pending.verifier,
      ...(app.clientSecret ? { client_secret: app.clientSecret } : {}),
    }).toString(),
  });
  const body = (await res.json().catch(() => null)) as { refresh_token?: unknown; scope?: unknown } | null;
  if (!res.ok || typeof body?.refresh_token !== "string") throw new Error(`the provider did not issue a refresh token (HTTP ${res.status}). Nothing was written.`);
  // Nothing wider than was asked for is ever kept. (Microsoft names a scope with or without its address in front.)
  const short = (s: string) => s.replace(/^https:\/\/graph\.microsoft\.com\//i, "").toLowerCase();
  const asked = new Set(SCOPES[pending.provider].map(short));
  const harmless = new Set(["openid", "profile", "email", "offline_access", "user.read"]);
  const extra = String(body.scope ?? "").split(/\s+/).filter(Boolean).map(short).filter((s) => !asked.has(s) && !harmless.has(s));
  if (extra.length > 0) throw new Error("the provider granted more than was asked for. Nothing was written. Begin again.");
  return { refreshToken: body.refresh_token, variable: VARIABLE[pending.provider] };
}

function appFromEnv(provider: Provider): AppCredentials {
  const env = process.env;
  return provider === "google"
    ? { clientId: env.OWNER_GMAIL_OAUTH_CLIENT_ID || env.GMAIL_OAUTH_CLIENT_ID || "", clientSecret: env.OWNER_GMAIL_OAUTH_CLIENT_SECRET || env.GMAIL_OAUTH_CLIENT_SECRET }
    : { clientId: env.MS_OAUTH_CLIENT_ID || "", clientSecret: env.MS_OAUTH_CLIENT_SECRET, tenant: env.MS_OAUTH_TENANT };
}

async function main(): Promise<void> {
  try { process.loadEnvFile(".env"); } catch { /* no .env file: the environment has to provide them */ }
  const [step, arg] = process.argv.slice(2);
  const file = path.resolve(".mail-consent.json");
  if (step === "begin") {
    if (arg !== "google" && arg !== "microsoft") throw new Error("say which: npm run mail-consent -- begin google   or   begin microsoft");
    const app = appFromEnv(arg);
    if (!app.clientId) throw new Error(arg === "google" ? "OWNER_GMAIL_OAUTH_CLIENT_ID (or GMAIL_OAUTH_CLIENT_ID) is needed." : "MS_OAUTH_CLIENT_ID is needed.");
    const begun = beginConsent(arg, app);
    writeFileSync(file, JSON.stringify(begun.pending), { mode: 0o600 });
    const screen = CONSENT_SCREENS[arg];
    console.log(`Send the client this address. They open it in their own browser, signed in to the mailbox the emails will go from:\n\n${begun.url}\n`);
    console.log(`The page will ask them to allow:\n${screen.asks.map((a) => `  - ${a}`).join("\n")}\n(As written in the provider's documentation; check it against the real screen the first time.)\n`);
    console.log("After they say yes their browser will show that it cannot connect. That is expected. Ask them to copy the whole address from the address bar and send it to you, then run:\n\n  npm run mail-consent -- finish \"<that address>\"\n\nwithin the hour.");
    return;
  }
  if (step === "finish") {
    if (!arg) throw new Error("paste the address the client sent back, in quotes");
    if (!existsSync(file)) throw new Error("nothing was begun on this machine. Run begin first.");
    const pending = JSON.parse(readFileSync(file, "utf8")) as Pending;
    const done = await finishConsent(pending, arg, appFromEnv(pending.provider));
    const out = path.resolve(process.env.MAIL_CONSENT_OUT ?? ".env.railway");
    writeEnvValue(out, done.variable, done.refreshToken);
    rmSync(file, { force: true });
    console.log(`The refresh token was written to ${out} as ${done.variable}. It has not been printed. Set it on the client's service (see DEPLOY.md).`);
    return;
  }
  throw new Error("npm run mail-consent -- begin google|microsoft   then   npm run mail-consent -- finish \"<address>\"");
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main().then(() => process.exit(0), (err: unknown) => { console.error(err instanceof Error ? err.message : "it did not work"); process.exit(1); });
