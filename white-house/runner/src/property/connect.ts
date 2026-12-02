import { ownerMailboxFromEnv, type Mailbox } from "../control/connectors/mailbox.js";
import type { PropertyMode } from "./common.js";

type Env = Record<string, string | undefined>;

/**
 * The CLIENT's mailbox, for emails to estate agents. On a client's own service the variables that elsewhere name
 * the owner's mailbox (`OWNER_MAIL_ADDRESS`, `OWNER_GMAIL_OAUTH_*`) name the client's: the service holds one
 * tenant, and that tenant's mailbox is the only one there.
 *
 * IN DRY RUN NOTHING IS BUILT. The variables are not read and no transport object exists in the process, whatever
 * is set: there is nothing that could send. Only an explicit "live" builds one.
 */
export function clientMailboxFromEnv(env: Env, mode: PropertyMode, build: typeof ownerMailboxFromEnv = ownerMailboxFromEnv): { mailbox: Mailbox | null; why: string | null } {
  if (mode !== "live") return { mailbox: null, why: "dry run: no mailbox is built" };
  return build(env);
}
