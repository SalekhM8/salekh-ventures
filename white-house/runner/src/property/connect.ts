import { createGraphMailbox } from "../control/connectors/graph-mail.js";
import { ownerMailboxFromEnv, type Mailbox } from "../control/connectors/mailbox.js";
import type { PropertyMode } from "./common.js";

type Env = Record<string, string | undefined>;

/**
 * The CLIENT's mailbox, for emails to estate agents. On a client's own service the variables that elsewhere name
 * the owner's mailbox (`OWNER_MAIL_ADDRESS`, `OWNER_GMAIL_OAUTH_*`) name the client's: the service holds one
 * tenant, and that tenant's mailbox is the only one there.
 *
 * WH_CLIENT_MAIL_PROVIDER   "gmail" (the default) or "microsoft". Anything else stops the start.
 *   gmail       OWNER_MAIL_ADDRESS, OWNER_GMAIL_OAUTH_REFRESH_TOKEN, and the OAuth client
 *               (OWNER_GMAIL_OAUTH_CLIENT_ID and _SECRET, or GMAIL_OAUTH_CLIENT_ID and _SECRET).
 *               Sending and message metadata only: the read back is by the sent message's own id, never a search.
 *   microsoft   OWNER_MAIL_ADDRESS, MS_OAUTH_CLIENT_ID, MS_OAUTH_REFRESH_TOKEN, and optionally MS_OAUTH_TENANT
 *               (default "common") and MS_OAUTH_CLIENT_SECRET (only for an app registered as confidential).
 *
 * IN DRY RUN NOTHING IS BUILT. The variables are not read and no transport object exists in the process, whatever
 * is set: there is nothing that could send. Only an explicit "live" builds one.
 */
export function clientMailboxFromEnv(env: Env, mode: PropertyMode, build: typeof ownerMailboxFromEnv = ownerMailboxFromEnv): { mailbox: Mailbox | null; why: string | null } {
  if (mode !== "live") return { mailbox: null, why: "dry run: no mailbox is built" };
  const provider = env.WH_CLIENT_MAIL_PROVIDER ?? "gmail";
  if (provider === "gmail") return build(env, { readBack: "by_id" });
  if (provider !== "microsoft") throw new Error("WH_CLIENT_MAIL_PROVIDER must be gmail or microsoft");
  const address = env.OWNER_MAIL_ADDRESS?.trim();
  const missing = [["OWNER_MAIL_ADDRESS", address], ["MS_OAUTH_CLIENT_ID", env.MS_OAUTH_CLIENT_ID], ["MS_OAUTH_REFRESH_TOKEN", env.MS_OAUTH_REFRESH_TOKEN]].filter(([, v]) => !v).map(([n]) => n);
  if (missing.length > 0) return { mailbox: null, why: `not set: ${missing.join(", ")}` };
  return {
    mailbox: createGraphMailbox({
      address: address as string, clientId: env.MS_OAUTH_CLIENT_ID as string, tenant: env.MS_OAUTH_TENANT || "common", refreshToken: env.MS_OAUTH_REFRESH_TOKEN as string,
      ...(env.MS_OAUTH_CLIENT_SECRET ? { clientSecret: env.MS_OAUTH_CLIENT_SECRET } : {}),
    }),
    why: null,
  };
}
