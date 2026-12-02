// The client's mailbox, Google or Microsoft: the Microsoft Graph transport, Gmail with the narrow read-back, and
// the consent the client gives in their own browser. No provider is called: both are stubs in memory.
// Every address, id, token and secret here is a TEST FIXTURE.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createGmailApiMailbox, GMAIL_CLIENT_SCOPES, GMAIL_SCOPES } from "../dist/control/connectors/gmail-api.js";
import { createGraphMailbox, GRAPH_SCOPES } from "../dist/control/connectors/graph-mail.js";
import { MailboxLoginError, MailboxUnreachableError } from "../dist/control/connectors/mailbox.js";
import { beginConsent, CONSENT_SCREENS, finishConsent, readLanding } from "../dist/mail-consent.js";
import { clientMailboxFromEnv } from "../dist/property/connect.js";

const ADDRESS = "client@fixture-client.example.test";
const MAIL = { to: "sales@fixture-agents.example.test", subject: "Enquiry about 1 Fixture Alder Row, ZZ1 1ZZ £", text: "Hello,\n\nA fixture message.\n\nKind regards,\nFixture Client" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Microsoft, as a stub: the token endpoint, sendMail, and Sent Items. It keeps what it is sent. */
function microsoft({ tokenStatus = 200, sendStatus = 202, rewriteId = false } = {}) {
  const calls = [];
  const sent = [];
  const fetcher = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({ url: String(url), method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers)), body: init.body });
    if (u.host === "login.microsoftonline.com") {
      if (tokenStatus !== 200) return json({ error: "invalid_grant", error_description: "fixture: the token has expired for client@fixture-client.example.test" }, tokenStatus);
      return json({ access_token: "fixture-access-token", expires_in: 3600, refresh_token: "fixture-rotated-refresh-token", scope: "Mail.Send Mail.ReadBasic" });
    }
    if (u.host !== "graph.microsoft.com") throw new Error(`unexpected host ${u.host}`);
    if (u.pathname === "/v1.0/me/sendMail") {
      if (sendStatus !== 202) return json({ error: { code: "ErrorFixture", message: "fixture: could not send to sales@fixture-agents.example.test" } }, sendStatus);
      const mime = Buffer.from(String(init.body), "base64").toString("utf8");
      const id = /^Message-ID: (.+)$/m.exec(mime)?.[1];
      sent.push({ mime, internetMessageId: rewriteId ? "<rewritten@fixture.example.test>" : id });
      return new Response(null, { status: 202 });
    }
    if (u.pathname === "/v1.0/me/mailFolders/sentitems/messages") {
      const wanted = /internetMessageId eq '(.+)'/.exec(u.searchParams.get("$filter") ?? "")?.[1];
      return json({ value: sent.filter((m) => m.internetMessageId === wanted).map((_, i) => ({ id: `fixture-graph-id-${i}` })) });
    }
    if (u.pathname === "/v1.0/me/mailFolders/sentitems") return json({ id: "fixture-sent-folder" });
    return json({ error: { code: "NotFound" } }, 404);
  };
  return { calls, sent, fetcher };
}
const graph = (ms, over = {}) => createGraphMailbox({ address: ADDRESS, clientId: "fixture-client-id", tenant: "common", refreshToken: "fixture-refresh-token", fetch: ms.fetcher, ...over });

test("Microsoft Graph: one plain message is sent as the signed-in user over HTTPS, and read back from Sent Items by its own id", async () => {
  const ms = microsoft();
  const box = graph(ms);
  assert.deepEqual([box.address, box.transport], [ADDRESS, "graph_api"]);
  const { messageId } = await box.send(MAIL);
  assert.match(messageId, /^<[0-9a-f-]{36}@fixture-client\.example\.test>$/);
  // Every call was to Microsoft, over HTTPS, and nowhere else.
  assert.ok(ms.calls.every((c) => /^https:\/\/(login\.microsoftonline\.com|graph\.microsoft\.com)\//.test(c.url)));
  const token = ms.calls[0];
  assert.equal(token.url, "https://login.microsoftonline.com/common/oauth2/v2.0/token");
  const form = new URLSearchParams(token.body);
  assert.deepEqual([form.get("grant_type"), form.get("client_id"), form.get("refresh_token"), form.get("client_secret")], ["refresh_token", "fixture-client-id", "fixture-refresh-token", null]);
  assert.equal(form.get("scope"), GRAPH_SCOPES.join(" "));
  // The message: as the user ("me"), as MIME, saved to Sent Items by Microsoft, with our Message-ID and nothing forged.
  const send = ms.calls.find((c) => c.url.endsWith("/me/sendMail"));
  assert.deepEqual([send.method, send.headers["content-type"], send.headers.authorization], ["POST", "text/plain", "Bearer fixture-access-token"]);
  const mime = ms.sent[0].mime;
  assert.match(mime, new RegExp(`^From: ${ADDRESS}\\r\\nTo: ${MAIL.to}\\r\\nSubject: =\\?UTF-8\\?B\\?`));
  assert.ok(mime.includes(`Message-ID: ${messageId}\r\n`));
  assert.equal(Buffer.from(mime.split("\r\n\r\n")[1].replace(/\r\n/g, ""), "base64").toString("utf8"), MAIL.text);
  // Read back: one search of Sent Items for exactly that id. Nothing else of the mailbox is listed or opened.
  assert.equal(await box.sentContains(messageId), true);
  assert.equal(await box.sentContains("<somebody-elses@fixture.example.test>"), false);
  const reads = ms.calls.filter((c) => c.method === "GET");
  assert.ok(reads.every((c) => c.url.startsWith("https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages?") && new URL(c.url).searchParams.get("$select") === "id" && new URL(c.url).searchParams.get("$top") === "1"));
  // It reads no replies: the room does not read the client's mailbox.
  assert.deepEqual(await box.findReplies({ messageId, address: MAIL.to, ownDomain: null, since: new Date(0) }), []);
  assert.equal(ms.calls.filter((c) => c.url.includes("oauth2")).length, 1, "the access token is kept in memory and used again");
  assert.deepEqual(await box.check(), { out: { reachable: true }, in: { reachable: true } });
  // A header cannot be forged through the subject or the recipient.
  await box.send({ ...MAIL, subject: "Fixture\r\nBcc: someone@fixture-elsewhere.example.test" });
  assert.ok(!/^Bcc:/m.test(ms.sent[1].mime));
});

test("Microsoft Graph: the scopes are the narrowest that send and read back; a confidential client's secret and a tenant are used when given; a new refresh token is handed on, never logged", async () => {
  assert.deepEqual(GRAPH_SCOPES, ["offline_access", "https://graph.microsoft.com/Mail.Send", "https://graph.microsoft.com/Mail.ReadBasic"]);
  const ms = microsoft();
  const rotated = [];
  const box = graph(ms, { tenant: "fixture-tenant-id", clientSecret: "fixture-client-secret", onRefreshToken: (t) => rotated.push(t) });
  await box.send(MAIL);
  assert.equal(ms.calls[0].url, "https://login.microsoftonline.com/fixture-tenant-id/oauth2/v2.0/token");
  assert.equal(new URLSearchParams(ms.calls[0].body).get("client_secret"), "fixture-client-secret");
  assert.deepEqual(rotated, ["fixture-rotated-refresh-token"]);
  assert.throws(() => graph(ms, { tenant: "evil.example.test/x" }), /tenant/);
});

test("Microsoft Graph: the three ways a send can fail are told apart, and no error carries an address or Microsoft's own words", async () => {
  // The login is refused (the refresh token has expired or was revoked): it certainly did not go.
  const refused = await graph(microsoft({ tokenStatus: 400 })).send(MAIL).then(() => null, (e) => e);
  assert.ok(refused instanceof MailboxLoginError);
  // Microsoft was never reached: it certainly did not go.
  const down = createGraphMailbox({ address: ADDRESS, clientId: "x", tenant: "common", refreshToken: "x", fetch: async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); } });
  const unreachable = await down.send(MAIL).then(() => null, (e) => e);
  assert.ok(unreachable instanceof MailboxUnreachableError);
  assert.equal(unreachable.networkCode, "ENOTFOUND");
  // Microsoft was reached and the send was not accepted: it may have gone.
  const failed = await graph(microsoft({ sendStatus: 500 })).send(MAIL).then(() => null, (e) => e);
  assert.deepEqual([failed.code, failed.networkCode, failed instanceof MailboxLoginError], ["mail_send_failed", "HTTP_500", false]);
  for (const err of [refused, unreachable, failed]) assert.ok(!/fixture-client|fixture-agents|could not send|expired for/.test(`${err.message} ${JSON.stringify(err)}`));
  // Too many calls is "slow down", not a refused login.
  const slow = await graph(microsoft({ sendStatus: 429 })).send(MAIL).then(() => null, (e) => e);
  assert.deepEqual([slow.code, slow.networkCode], ["mail_send_failed", "RATE_LIMITED"]);
  // If Microsoft gave the message another id, the read back says so: not confirmed, never "confirmed" by guesswork.
  const other = microsoft({ rewriteId: true });
  const box = graph(other);
  const { messageId } = await box.send(MAIL);
  assert.equal(await box.sentContains(messageId), false);
});

test("Gmail for a client: sending, and reading back by the message's own id with the metadata permission only (never a search of the mailbox)", async () => {
  assert.deepEqual(GMAIL_CLIENT_SCOPES, ["https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/gmail.metadata"]);
  assert.ok(GMAIL_SCOPES.includes("https://www.googleapis.com/auth/gmail.readonly"), "the owner's own mailboxes are as they were");
  const calls = [];
  const fetcher = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push(`${init.method ?? "GET"} ${u.pathname}${u.search}`);
    if (u.host === "oauth2.googleapis.com") return json({ access_token: "fixture-access-token", expires_in: 3600 });
    if (u.pathname.endsWith("/messages/send")) return json({ id: "fixture-gmail-id-1" });
    if (u.pathname.endsWith("/messages/fixture-gmail-id-1")) return json({ id: "fixture-gmail-id-1", labelIds: ["SENT"], payload: { headers: [{ name: "Message-ID", value: "<fixture-given-by-google@mail.example.test>" }] } });
    // With the metadata permission Google refuses any search: the transport must never try one.
    if (u.searchParams.has("q")) return json({ error: { errors: [{ reason: "forbidden" }] } }, 403);
    return json({}, 404);
  };
  const box = createGmailApiMailbox({ address: ADDRESS, clientId: "x", clientSecret: "y", refreshToken: "z", fetch: fetcher, readBack: "by_id" });
  const { messageId } = await box.send(MAIL);
  assert.equal(messageId, "<fixture-given-by-google@mail.example.test>");
  assert.equal(await box.sentContains(messageId), true);
  assert.equal(await box.sentContains("<not-one-this-process-sent@fixture.example.test>"), false);
  assert.deepEqual(await box.findReplies({ messageId, address: MAIL.to, ownDomain: null, since: new Date(0) }), []);
  assert.ok(calls.every((c) => !c.includes("?q=") && !c.includes("&q=")), calls.join("\n"));
  assert.ok(calls.filter((c) => c.startsWith("GET")).every((c) => /\/messages\/fixture-gmail-id-1\?format=metadata/.test(c)));
});

test("which provider: chosen by one variable, and in dry run neither is built or even read", () => {
  const google = { OWNER_MAIL_ADDRESS: ADDRESS, OWNER_GMAIL_OAUTH_CLIENT_ID: "x", OWNER_GMAIL_OAUTH_CLIENT_SECRET: "y", OWNER_GMAIL_OAUTH_REFRESH_TOKEN: "z" };
  const ms = { OWNER_MAIL_ADDRESS: ADDRESS, WH_CLIENT_MAIL_PROVIDER: "microsoft", MS_OAUTH_CLIENT_ID: "x", MS_OAUTH_REFRESH_TOKEN: "z" };
  assert.deepEqual([clientMailboxFromEnv(google, "live").mailbox?.transport, clientMailboxFromEnv({ ...google, WH_CLIENT_MAIL_PROVIDER: "gmail" }, "live").mailbox?.transport], ["gmail_api", "gmail_api"]);
  assert.deepEqual([clientMailboxFromEnv(ms, "live").mailbox?.transport, clientMailboxFromEnv(ms, "live").mailbox?.address], ["graph_api", ADDRESS]);
  // Half set is not set: nothing is built, and why is said by naming variables only.
  const half = clientMailboxFromEnv({ ...ms, MS_OAUTH_REFRESH_TOKEN: undefined }, "live");
  assert.deepEqual([half.mailbox, /MS_OAUTH_REFRESH_TOKEN/.test(half.why)], [null, true]);
  assert.equal(clientMailboxFromEnv({ ...ms, OWNER_MAIL_ADDRESS: undefined }, "live").mailbox, null);
  assert.throws(() => clientMailboxFromEnv({ ...google, WH_CLIENT_MAIL_PROVIDER: "outlook" }, "live"), /WH_CLIENT_MAIL_PROVIDER must be gmail or microsoft/);
  // Dry run: nothing, whatever is set, even a provider that does not exist.
  for (const env of [google, ms, { ...google, WH_CLIENT_MAIL_PROVIDER: "outlook" }]) assert.deepEqual(clientMailboxFromEnv(env, "dry_run"), { mailbox: null, why: "dry run: no mailbox is built" });
});

test("consent: the client opens the provider's own screen in their own browser; the secret half stays here; only the answer to this request is accepted", async () => {
  for (const provider of ["google", "microsoft"]) {
    const begun = beginConsent(provider, { clientId: "fixture-client-id", tenant: "common" });
    const url = new URL(begun.url);
    assert.equal(url.origin + url.pathname, provider === "google" ? "https://accounts.google.com/o/oauth2/v2/auth" : "https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
    // Exactly the narrow permissions, and nothing wider.
    assert.equal(url.searchParams.get("scope"), (provider === "google" ? GMAIL_CLIENT_SCOPES : GRAPH_SCOPES).join(" "));
    assert.ok(!/readonly|Mail\.Read(\s|$)|ReadWrite|mail\.google\.com\/(\s|$)/.test(url.searchParams.get("scope")));
    assert.deepEqual([url.searchParams.get("response_type"), url.searchParams.get("code_challenge_method"), url.searchParams.get("state")], ["code", "S256", begun.pending.state]);
    // The address to send the client carries the challenge, never the verifier and never a secret.
    assert.equal(url.searchParams.get("code_challenge"), createHash("sha256").update(begun.pending.verifier).digest("base64url"));
    assert.ok(!begun.url.includes(begun.pending.verifier) && !/secret/i.test(begun.url));
    assert.equal(url.searchParams.get("redirect_uri"), provider === "google" ? "http://127.0.0.1:53682/" : "http://localhost:53682/");
    assert.notEqual(beginConsent(provider, { clientId: "fixture-client-id", tenant: "common" }).pending.state, begun.pending.state);

    // The address the client's browser lands on (nothing is listening there: it is copied from the address bar and sent back).
    const landing = `${begun.pending.redirectUri}?code=fixture-code&state=${begun.pending.state}`;
    assert.deepEqual(readLanding(landing, begun.pending), { code: "fixture-code" });
    assert.throws(() => readLanding(`${begun.pending.redirectUri}?code=fixture-code&state=someone-elses`, begun.pending), /not the answer to the request/);
    assert.throws(() => readLanding(`${begun.pending.redirectUri}?error=access_denied&state=${begun.pending.state}`, begun.pending), /permission was not given/);
    assert.throws(() => readLanding("not an address", begun.pending), /address/);
    assert.throws(() => readLanding(landing, { ...begun.pending, createdAt: Date.now() - 2 * 60 * 60_000 }), /too long ago/);

    // The exchange, on the owner's side: the code, the verifier, and (where there is one) the client's secret.
    const calls = [];
    const granted = provider === "google" ? GMAIL_CLIENT_SCOPES.join(" ") : "Mail.Send Mail.ReadBasic offline_access";
    const exchange = async (u, init) => { calls.push({ url: String(u), form: new URLSearchParams(init.body) }); return json({ refresh_token: "fixture-new-refresh-token", scope: granted }); };
    const done = await finishConsent(begun.pending, landing, { clientId: "fixture-client-id", clientSecret: "fixture-client-secret", tenant: "common" }, exchange);
    assert.deepEqual(done, { refreshToken: "fixture-new-refresh-token", variable: provider === "google" ? "OWNER_GMAIL_OAUTH_REFRESH_TOKEN" : "MS_OAUTH_REFRESH_TOKEN" });
    assert.equal(calls[0].url, provider === "google" ? "https://oauth2.googleapis.com/token" : "https://login.microsoftonline.com/common/oauth2/v2.0/token");
    assert.deepEqual([calls[0].form.get("grant_type"), calls[0].form.get("code"), calls[0].form.get("code_verifier"), calls[0].form.get("redirect_uri"), calls[0].form.get("client_secret")],
      ["authorization_code", "fixture-code", begun.pending.verifier, begun.pending.redirectUri, "fixture-client-secret"]);
    // Wider access than was asked for is refused: nothing is kept.
    const wider = async () => json({ refresh_token: "fixture-wide-token", scope: provider === "google" ? `${granted} https://mail.google.com/` : `${granted} Mail.ReadWrite` });
    await assert.rejects(finishConsent(begun.pending, landing, { clientId: "fixture-client-id", tenant: "common" }, wider), /more than was asked for/);
    await assert.rejects(finishConsent(begun.pending, landing, { clientId: "fixture-client-id", tenant: "common" }, async () => json({ error: "invalid_grant" }, 400)), /did not issue/);
    // What each screen will tell the client is written down for the owner to pass on.
    assert.ok(CONSENT_SCREENS[provider].asks.length >= 2 && CONSENT_SCREENS[provider].verified === false);
  }
});
