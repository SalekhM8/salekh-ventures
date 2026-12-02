import { randomUUID } from "node:crypto";
import { ControlError } from "../errors.js";
import { toRfc822 } from "./gmail-api.js";
import { isConnectionFailure, MailboxLoginError, MailboxUnreachableError, networkCodeOf, type Mailbox, type MailCheck } from "./mailbox.js";

/**
 * A Microsoft 365 or Outlook mailbox over Microsoft Graph: HTTPS only. For a client whose mail is with Microsoft.
 *
 * Two things, and no others:
 *   send          one plain text message, as the signed-in user (POST /me/sendMail, in MIME form, so the message
 *                 carries a Message-ID of our own making)
 *   sentContains  is a message with that Message-ID in Sent Items (one search of that one folder, for that one id,
 *                 returning its id and nothing else)
 * It never reads replies (`findReplies` answers nothing), never lists the mailbox, and never opens a message.
 *
 * Permissions asked for, and no wider: Mail.Send (send as the user), Mail.ReadBasic (see that a message exists,
 * without its body or attachments), and offline_access (so the server can go on working without the user present).
 *
 * NOT VERIFIED AGAINST MICROSOFT. This is written from Microsoft's documentation as I know it and tested against a
 * stub that encodes the same understanding. Two things in particular must be watched on the first real send:
 *   - whether Exchange keeps the Message-ID given in the MIME (if it replaces it, the read back says "not
 *     confirmed", which the gateway treats as a failed check);
 *   - that Microsoft issues a new refresh token on each use and expects the newest to be kept (`onRefreshToken`).
 *
 * The access token is held in memory only. No token, and nothing Microsoft says in an error, is ever in an error or a log.
 */

export const GRAPH_SCOPES = ["offline_access", "https://graph.microsoft.com/Mail.Send", "https://graph.microsoft.com/Mail.ReadBasic"] as const;
const GRAPH = "https://graph.microsoft.com/v1.0/me";
/** "common", "organizations", "consumers", a tenant id, or a tenant's domain. Nothing that could change the host or the path. */
const TENANT = /^[A-Za-z0-9][A-Za-z0-9.-]{0,99}$/;
export const microsoftTokenUrl = (tenant: string): string => `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;

export interface GraphMailOptions {
  address: string;
  clientId: string;
  /** Only for an app registered as a confidential client. A public client (with PKCE) has none. */
  clientSecret?: string;
  tenant: string;
  refreshToken: string;
  /** Called with the new refresh token each time Microsoft issues one. Whoever is given it must keep it somewhere safe. */
  onRefreshToken?: (token: string) => void;
  fetch?: typeof fetch;
  now?: () => number;
}

export function createGraphMailbox(options: GraphMailOptions): Mailbox {
  if (!TENANT.test(options.tenant) || options.tenant.includes("..")) throw new Error("the Microsoft tenant must be common, organizations, consumers, a tenant id or a domain");
  const doFetch = options.fetch ?? fetch;
  const clock = options.now ?? Date.now;
  const domain = options.address.split("@")[1] ?? "localhost";
  let token: { value: string; until: number } | null = null;
  let refreshToken = options.refreshToken;

  /** A call that never reached Microsoft failed at the connection: nothing was handed over. */
  async function reach(url: string, init: RequestInit): Promise<Response> {
    try {
      return await doFetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      if (isConnectionFailure(err)) throw new MailboxUnreachableError(networkCodeOf(err) as string);
      throw Object.assign(new ControlError("mailbox_failed", "the Microsoft Graph call did not complete"), { networkCode: networkCodeOf(err) ?? ((err as { name?: string } | null)?.name === "TimeoutError" ? "ETIMEDOUT" : null) });
    }
  }

  async function accessToken(): Promise<string> {
    if (token && token.until > clock() + 60_000) return token.value;
    const res = await reach(microsoftTokenUrl(options.tenant), {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token", client_id: options.clientId, refresh_token: refreshToken, scope: GRAPH_SCOPES.join(" "),
        ...(options.clientSecret ? { client_secret: options.clientSecret } : {}),
      }).toString(),
    });
    // invalid_grant: the refresh token has expired or consent was withdrawn. The same as a refused login: nothing was sent or read.
    if (res.status === 400 || res.status === 401) throw new MailboxLoginError();
    if (!res.ok) throw Object.assign(new ControlError("mailbox_failed", "Microsoft did not issue an access token"), { networkCode: `HTTP_${res.status}` });
    const body = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown; refresh_token?: unknown } | null;
    if (typeof body?.access_token !== "string") throw new ControlError("mailbox_failed", "Microsoft did not issue an access token");
    token = { value: body.access_token, until: clock() + (typeof body.expires_in === "number" ? body.expires_in : 3000) * 1000 };
    if (typeof body.refresh_token === "string" && body.refresh_token !== refreshToken) {
      refreshToken = body.refresh_token;
      options.onRefreshToken?.(refreshToken);
    }
    return token.value;
  }

  async function api(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await reach(`${GRAPH}${path}`, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${await accessToken()}` } });
    if (res.status === 429) throw Object.assign(new ControlError("mailbox_failed", "Microsoft asked for fewer calls"), { networkCode: "RATE_LIMITED" });
    if (res.status === 401 || res.status === 403) { token = null; throw new MailboxLoginError(); }
    // Microsoft's own words are not passed on: they can quote an address.
    if (!res.ok) throw Object.assign(new ControlError("mailbox_failed", "Microsoft Graph refused the call"), { networkCode: `HTTP_${res.status}` });
    return res;
  }

  return {
    address: options.address,
    transport: "graph_api",

    async send(mail) {
      const messageId = `<${randomUUID()}@${domain}>`;
      // Getting a token comes first. If that fails, nothing has been handed over.
      await accessToken();
      try {
        // MIME form: the body is the whole message, base64, as text/plain. Microsoft saves it to Sent Items itself.
        await api("/sendMail", { method: "POST", headers: { "content-type": "text/plain" }, body: Buffer.from(toRfc822(options.address, mail, messageId, new Date(clock())), "utf8").toString("base64") });
      } catch (err) {
        if (err instanceof MailboxUnreachableError || err instanceof MailboxLoginError) throw err;
        // Microsoft was reached and spoken to. Whether it took the message cannot be known from here: it may have gone.
        throw Object.assign(new ControlError("mail_send_failed", "Microsoft Graph did not accept the message"), { networkCode: (err as { networkCode?: string | null }).networkCode ?? null });
      }
      return { messageId };
    },

    async sentContains(messageId) {
      const query = new URLSearchParams({ $filter: `internetMessageId eq '${messageId.replace(/'/g, "''")}'`, $select: "id", $top: "1" });
      const res = await api(`/mailFolders/sentitems/messages?${query}`);
      const body = (await res.json().catch(() => null)) as { value?: unknown[] } | null;
      return Array.isArray(body?.value) && body.value.length > 0;
    },

    /** Replies are not read: the client reads their own inbox. */
    async findReplies() {
      return [];
    },

    async check(): Promise<MailCheck> {
      const one = (work: () => Promise<unknown>) => work().then(() => ({ reachable: true }), (err: unknown) => ({
        reachable: false,
        code: err instanceof MailboxLoginError ? "EAUTH" : err instanceof MailboxUnreachableError ? err.networkCode : ((err as { networkCode?: string | null }).networkCode ?? "EFAILED"),
      }));
      // Out: a token can be had. In: the Sent Items folder can be seen. Nothing is sent and no message is read.
      const out = await one(() => accessToken());
      const inward = out.reachable ? await one(() => api("/mailFolders/sentitems?$select=id")) : out;
      return { out, in: inward };
    },
  };
}
