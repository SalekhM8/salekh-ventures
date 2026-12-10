# Deploying the runner

The image is built from `white-house/Dockerfile` with `white-house/` as the build context. It needs no shell access and no manual database step: everything the database needs is done by the container when it starts.

## What happens at start

`CMD` is `node dist/start.js`. It does two things, in two processes:

1. **Setup, as root, once per start** (only when `DATABASE_URL_ADMIN` is set). Under a database lock, so two instances cannot do it together:
   - applies any migration not yet applied (the files are in `/opt/white-house-db/migrations`, readable by root only);
   - creates or updates three logins, `wh_live_agent`, `wh_live_gateway` and `wh_live_ui`, each a member of one White House role and nothing else, with the passwords given;
   - seeds the tenant (with the id in `WH_TENANT_ID`), its floors, rooms, default budgets, the outreach settings and schedule, the enquiry cap and rung. It only ever adds what is missing;
   - **on the first boot only** (the tenant has no outreach settings yet), applies `WH_BOOTSTRAP_CONFIG` in place of the defaults.
   If any step fails it prints one line starting `BOOTSTRAP FAILED` (never a URL or a password) and exits 1. The server is not started.
2. **The server, as uid 1000**, with `DATABASE_URL_ADMIN`, `WH_BOOTSTRAP_CONFIG` and every variable like them (`DATABASE_URL`, `PGPASSWORD`, `POSTGRES_PASSWORD` and so on) taken out of its environment. It builds its three connection URLs from `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_NAME` and the three passwords, then removes the passwords from its own environment too. Agent runs are given a bare environment, as before.

## Environment variables

Names only. **S** marks a secret.

| Variable | | What it is |
|---|---|---|
| `DATABASE_URL_ADMIN` | **S** | The database owner's private URL (`postgres://postgres:...@...railway.internal:5432/railway`). Used by the setup step only. |
| `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_NAME` | | The private host, port and database name. The server builds its own three URLs from these. |
| `WH_DB_PASSWORD_AGENT`, `WH_DB_PASSWORD_GATEWAY`, `WH_DB_PASSWORD_UI` | **S** | Three different passwords, 16 characters or more each. You invent them. Changing one and restarting changes the login's password. |
| `WH_TENANT_ID` | | The tenant's uuid. Use the one from the local machine so the two match. |
| `WH_OWNER_NAME`, `WH_OWNER_EMAIL` | **S** (personal) | The owner, for the seed. Never in the repo. |
| `WH_BOOTSTRAP_CONFIG` | | Optional. One line of base64 from `npm run export-config -- --base64`. Used on the first boot only; harmless to leave, tidier to remove afterwards. |
| `WH_API_TOKEN` | **S** | 32 characters or more. The site's server sends it as a bearer token. A shorter one is refused on a public address. |
| `WH_TRUST_PROXY` | | Set to `1` on Railway, so failed logins are counted per caller and not per proxy. |
| `WH_ENQUIRY_RUNG` | | **The owner's switch.** `2`: each test enquiry needs a yes. `3`: test enquiries send themselves, inside the daily cap, the sending hours and the checks. Applied at each start as a new version of the rung in the owner's name, only when it changes something. Anything else stops the start. Unset: the rung is left where it is. |
| `WH_OUTREACH_SETTINGS_PATCH` | | **The owner's changes to the outreach settings.** One line of base64 of a JSON object holding only what is to change (see below). Checked like any settings, applied once as a new version in the owner's name, and not applied again while it stays the same. Anything wrong in it stops the start. |
| `WH_OUTREACH_ENABLED_TYPES` | | Optional. A comma separated list of kinds of business to have switched on, and every other kind off: `clinics,solicitors,financial-advisers,estate-agents,accountants,trades`. Applied at each start, as a new version of the settings only when it changes something. Unset: the kinds are left as they are. This is how a kind is switched on the server, which has no shell. |
| `WH_ROLE` | | `primary` (the default) or `standby`. Exactly one runner may be primary for a given test mailbox. |
| `MAIL_TRANSPORT` | | `smtp_imap` (the default: SMTP on 465, IMAP on 993, needs `TEST_MAILBOX_APP_PASSWORD`) or `gmail_api` (HTTPS only, needs the three below). **On Railway's Trial and Hobby plans outbound SMTP is blocked: use `gmail_api`.** |
| `GMAIL_OAUTH_CLIENT_ID`, `GMAIL_OAUTH_CLIENT_SECRET`, `GMAIL_OAUTH_REFRESH_TOKEN` | **S** | For `gmail_api`. See "Mail over the Gmail API" below. |
| `WH_REQUEUE_UNSENT_SINCE` | | Optional, a date `YYYY-MM-DD`. At start, enquiries marked failed since that day that never reached the mail server (or have no recorded reason) go back in the queue, and today's stop on sending is lifted. Remove it afterwards. |
| `ANTHROPIC_API_KEY_SALEKH` | **S** | The tenant's model key. |
| `GOOGLE_PLACES_API_KEY` | **S** | Finding businesses. Without it and with no search tool, Outreach cannot run. |
| `TEST_MAILBOX_ADDRESS`, `TEST_MAILBOX_APP_PASSWORD` | **S** | The test mailbox. Set on the primary only. |
| `COMPANIES_HOUSE_API_KEY` | **S** | Optional. Without it companies are "not checked". |
| `OWNER_MAIL_ADDRESS` | **S** (personal) | Optional. The OWNER's mailbox follow-up emails after a call are sent from (for example `hello@salekhventures.com`). Never the test mailbox (the same address is refused). Unset: follow-ups are drafted and approved, never sent, and each card offers a copy to send by hand. |
| `OWNER_GMAIL_OAUTH_REFRESH_TOKEN` | **S** | The owner mailbox's own refresh token, from `npm run gmail-authorise -- --owner`. Sent over the Gmail API, with the same OAuth client as the test mailbox (`GMAIL_OAUTH_CLIENT_ID`, `_SECRET`) unless `OWNER_GMAIL_OAUTH_CLIENT_ID` and `OWNER_GMAIL_OAUTH_CLIENT_SECRET` are set. |
| `POSTHOG_PERSONAL_API_KEY`, `POSTHOG_PROJECT_ID`, `POSTHOG_HOST` | **S** (the key) | Optional. Traffic totals for the Data room. |
| `WH_USD_TO_GBP` | | Optional. Without it a placeholder rate is used and said so in the log. |
| `PORT` | | Set by Railway. |
| `HOST` | | `0.0.0.0`, already set in the image. |

Do **not** set on this service: `AGENT_REACH_BIN` (the tool is not in the image; job adverts are simply not searched on the server and the shortlist says so once), `DATABASE_URL` (if Railway offers to inject it, decline: the server strips it anyway), `WH_BOOTSTRAP` (only for running the setup inside the server process, which the image does not do), `WH_RUN_UID`/`WH_RUN_GID` (default 1000, the image's `node` user).

## Order of operations

1. **Before anything, on the Mac:** `npm run build && npm run check-schemas`. All six must pass.
2. **On the Mac, with nothing waiting to be sent:** reject or let expire any enquiry approvals still pending in `wh_dev`, and do not approve any more there. See "Starting with an empty list" below.
3. **Export the settings:** `npm run export-config` to read them, then `npm run export-config -- --base64` for the one line to paste. It prints on stderr how many suppressions it left out (those that are about people). If that number is not 0, add them on the server by hand.
4. **Set the variables** in the table on the Railway service. `WH_ROLE` unset or `primary`.
5. **Deploy.** Watch the log for one line: `bootstrap: <n> migrations applied, 3 logins set, tenant ready, ...` (17 migrations on a first boot; on a database already set up, only the new ones). Then `white-house-runner listening on 0.0.0.0:<port> (API v1 on)`.
6. **Check:** `GET /health` answers `{"status":"ok"}` with no token. `GET /v1/house` answers 401 without the token and the house with it.
7. **Set the Mac to standby:** `WH_ROLE=standby` in `runner/.env`, restart the local runner. From then on it starts no runs, sends nothing and does not look in the mailbox.
8. **Point the site's server** at the Railway URL with the same `WH_API_TOKEN`.
9. Optional: remove `WH_BOOTSTRAP_CONFIG`. A second boot ignores it anyway.

A later deploy needs nothing special: the setup runs again, applies any new migration, writes the outreach settings again if they are in an older shape (the log line then ends "outreach settings written again for 1 room"), and changes nothing else. **A server whose settings were carried over before there was more than one kind of business has clinics switched on and every other kind off: set `WH_OUTREACH_ENABLED_TYPES` to switch the others on.**

## Starting with an empty list

The server starts with no businesses on its master list. That is deliberate, and safe as long as these hold:

- **Nothing sent from the Mac is unknown to the server.** "One enquiry per business, ever" is kept in each database separately. If an enquiry has been sent from the Mac, the server does not know and could send the same business a second one. Before switching, confirm `select count(*) from enquiries where status in ('sent','sending','failed')` is 0 in `wh_dev`. If it is not, those businesses must be suppressed on the server first (by domain), and their replies will only be read by the Mac.
- **Pending approvals on the Mac are dead.** A standby refuses them (409 `standby`). They expire after 24 hours.
- **Suppressions about people are not carried** (email addresses, phone numbers). The export says how many it left out.
- The rotation through places starts again from the top, so the first runs repeat Places calls already paid for locally. A small cost, not a risk.

## Not done: backups

(10 Dec 2026: the desk's database `Postgres-l691` now has a nightly backup with a tried restore, see "Desk database backups" at the end. The owner's `Postgres` and Mike's `Postgres-8il1` still have none.)

**There is no backup beyond whatever Railway's volume gives, and point-in-time recovery (BRIEF) is not confirmed.** Nothing in this code takes a backup: it has nowhere to put one. This is an open risk. What would close it: either Railway's own backups switched on for the Postgres service and a restore actually tried once, or an object store (a bucket) to which the runner writes a nightly `pg_dump`, with a restore tried once. Until then, a lost volume loses the master list, every suppression and the audit trail.

## Changing settings on the server

There is no shell, so settings are changed with `WH_OUTREACH_SETTINGS_PATCH`: a JSON object holding only what is to change, base64 encoded on one line.

```sh
# bank holidays (treated as a weekend day), a shorter sending day, and one kind's assumptions
echo -n '{"non_working_dates":["2026-12-25","2026-12-28","2027-01-01"],"enquiry_send_until":"21:00","business_types":[{"id":"trades","leak_assumptions":{"enquiries_a_month":{"low":10,"high":30}}}]}' | base64
```

Set the output as the variable and redeploy. The log line at start then says "the owner's settings patch applied".

- Objects are merged key by key. A list replaces the list that was there (so give the whole list of dates each time). `business_types` is merged kind by kind, by `id`: name a kind and give only what differs.
- It must pass the settings' own checks. An unknown key, a value past its limit, or anything that is not an outreach setting (a rung, the daily cap, a budget) stops the start with `BOOTSTRAP FAILED ... WH_OUTREACH_SETTINGS_PATCH is not valid`, and nothing of it is applied.
- It is applied once. Leaving the variable in place does nothing on later starts. To change something else, change the JSON: a different patch is applied on the next start, on top of the settings as they then are.
- The rung stays with `WH_ENQUIRY_RUNG`. The daily cap is not a setting and cannot be changed this way.
- Do not switch kinds on or off in a patch while `WH_OUTREACH_ENABLED_TYPES` is set: that variable is applied first on every start.

Useful keys: `non_working_dates`, `enquiry_no_send_dates`, `enquiry_send_from`, `enquiry_send_until`, `working_hours_from`, `working_hours_until`, `enquiry_slots`, `capture_threshold`, `min_estimated_leak`, `areas`, `areas_per_run`, `max_places_calls_per_run`, and per kind `leak_assumptions`, `search_phrases`, `excluded_groups`, `target_services`.

## Enquiries that send themselves

With `WH_ENQUIRY_RUNG=3`, the log line at start ends "test enquiries set to rung 3 (sent without asking)". From then on:

- Enquiries already waiting for a yes are withdrawn (never approved) and, if they pass today's checks, queued. The rest are closed unsent.
- Sending happens every day between 07:00 and 21:30 London time, 90 seconds apart, up to the daily cap, spread across three slots: working hours, weekday evenings and weekend daytime. Each enquiry waits for its own slot, so a third of a day's enquiries wait for the weekend. **Bank holidays are not known to the system**: set `non_working_dates` with a settings patch (above), and they are treated as weekend days.
- Each shortlist opens with how many were sent without asking. The full text of each is at `GET /v1/rooms/salekh-ventures:outreach/enquiries` (with the token; personal data).
- Sending stops for the day, and the shortlist opens with the reason, after more than three failed sends or bounces, any reply that reads as a complaint, or the mailbox refusing the login.
- To go back: set `WH_ENQUIRY_RUNG=2` and redeploy. Anything queued then waits for a yes. The kill switch (`POST /v1/kill-switch`) stops all sending at once without a deploy.

## Mail

At start the primary prints two lines, with an error code and nothing else when something is wrong:

```
mail transport: gmail_api
mail out: reachable            (or: unreachable (ETIMEDOUT))
mail in: reachable
```

While `mail out` is unreachable no enquiry is attempted, nothing is marked failed, and every shortlist opens with "MAIL CANNOT BE SENT FROM THIS SERVER". It is checked again before every round, so it clears by itself once fixed.

A failed send always leaves its reason: in the service log (`enquiry not sent: mail_unreachable ETIMEDOUT (put back in the queue)` or `enquiry failed to send: send_failed ECONNRESET (not tried again: it may have gone)`), as an event, and on the enquiry.

### Mail over the Gmail API

Needed where only HTTPS can leave the server.

**Google Cloud, once** (signed in as anyone who can own the project; the mailbox itself need not own it):

1. Create a project. Enable the **Gmail API**.
2. OAuth consent screen: user type **External** (or **Internal** if the test mailbox is in a Google Workspace you administer). Add the two scopes `.../auth/gmail.send` and `.../auth/gmail.readonly`. Add the **test mailbox's address as a test user**.
3. Credentials: create an **OAuth client ID** of type **Desktop app**. Its id and secret are `GMAIL_OAUTH_CLIENT_ID` and `GMAIL_OAUTH_CLIENT_SECRET`.

**On the Mac, once:**

```sh
# with GMAIL_OAUTH_CLIENT_ID and GMAIL_OAUTH_CLIENT_SECRET in runner/.env or the environment
npm run build && npm run gmail-authorise
```

It prints a Google address. Open it in a browser **signed in as the test mailbox**, allow the two permissions, and it writes `GMAIL_OAUTH_REFRESH_TOKEN` into `runner/.env.railway` without printing it. Copy that value, the client id and the secret to the Railway service, set `MAIL_TRANSPORT=gmail_api`, and redeploy. `TEST_MAILBOX_ADDRESS` stays; `TEST_MAILBOX_APP_PASSWORD` is no longer used.

**The catch: a refresh token expires after 7 days while the app's publishing status is "Testing"** (for an External app). Sending would then stop a week later with "the test mailbox refused the login (EAUTH)". To avoid it, either set the app's publishing status to **In production** (for one mailbox and these scopes it can stay unverified: Google shows an "unverified app" warning once at consent, which you accept), or use user type **Internal** with a Workspace mailbox. Then run `npm run gmail-authorise` again, because a token issued while in Testing still expires. I am stating this from Google's documentation as I know it, not from having done it here: check the consent screen's own wording when you set it up.

### The owner's mailbox, for follow-up emails

Follow-ups are written from Salekh, to someone he has spoken to, so they go from his own address and never from the test mailbox. Until this is set up they are copied from the card and sent by hand: that works with nothing below done.

1. In the same Google Cloud project, on the OAuth consent screen, add the owner's address (for example `hello@salekhventures.com`) as a test user (or, for a Workspace you administer, use user type Internal). The same two scopes.
2. On the Mac: `npm run build && npm run gmail-authorise -- --owner`. Open the address it prints **signed in as the owner's mailbox** (the Google account that owns that address, not the test mailbox) and allow both permissions. It writes `OWNER_GMAIL_OAUTH_REFRESH_TOKEN` into `runner/.env.railway` without printing it.
3. On the Railway service set `OWNER_MAIL_ADDRESS` and `OWNER_GMAIL_OAUTH_REFRESH_TOKEN` (the client id and secret are already there for the test mailbox) and redeploy. The log then says `owner mailbox: connected over the Gmail API`.

If the address is an alias ("send mail as") of another Google account rather than an account of its own, sign in as the account that owns it at step 2: Gmail only sends From an address that account may use. The 7 day expiry of refresh tokens in "Testing" (above) applies to this token too. Not tested against Google: the transport is the one the test mailbox uses, tested against a stub.

### Putting back the four from this morning

Set `WH_REQUEUE_UNSENT_SINCE=2026-11-17` (with the transport fixed) and redeploy. The log says how many were put back. Remove the variable afterwards; leaving it does no harm, since a row put back is no longer failed and every failure from now on records its reason.



---

# A client's service: the first client's Property room  (added 2 Dec 2026)

A client gets **their own runner service and their own Postgres service**, in the same Railway project, built from the same image. The site is shared: it sends each signed-in person's requests to their own tenant's runner and to no other. Nothing below has been done yet. Variables are given by name only: you invent or copy the values, and none is ever pasted into a chat.

`<SLUG>` below is the client's tenant slug in capitals with anything that is not a letter or digit as `_` (for the slug `mike`, `MIKE`).

## What to have ready

- The client's name and the email address they will sign in with.
- A slug for their tenant: lower case letters, digits and hyphens (for example `mike`). Not `pending`, and not the owner's own slug.
- A new uuid for their tenant id (any uuid generator).
- Three new database passwords (16 characters or more, all different) and a new API token (32 characters or more). **New ones: never the owner's service's.**

## In order, in one sitting

### 1. The owner's own service first (one redeploy)

This branch adds migrations 0023 to 0028 to the owner's database too (empty Property tables, and the two sign-up tables the site needs; 0028 is the leads: new columns on the empty `properties` table and two empty tables). Redeploy the owner's runner from this branch before anything else. The log line should say `6 migrations applied` (or however many are new: there are 28 in all).

Optional but recommended on the owner's service: set `WH_DB_LOCK` to `1`. It closes the owner's database to every login but its own three. It matters only if two databases ever share one Postgres server, which the steps below avoid.

Check: `GET /health` is ok, and the house opens as before.

### 2. A new Postgres service for the client

In the same Railway project: **New, Database, PostgreSQL.** A separate Postgres service, not a second database inside the owner's. (On one Postgres server every login can connect to every database unless told otherwise, so a separate service is the wall.) Note its private host, port, database name and its owner URL.

**Backups:** switch on Railway's backups for this Postgres service and try one restore before the client uses it for anything real. This is still an open risk for the owner's database as well.

### 3. A new runner service for the client

In the same project: **New, GitHub repo**, the same repository, root directory `white-house`, the same Dockerfile. Set these variables on it, and only these:

| Variable | | What it is |
|---|---|---|
| `WH_TENANT_PROFILE` | | `property-client`. Makes this a client's service: one Property room, no agents, no outreach. |
| `WH_TENANT_ID` | | The new uuid. |
| `WH_TENANT_SLUG` | | The client's slug. |
| `WH_TENANT_NAME` | | The client's or their company's name. |
| `WH_OWNER_NAME`, `WH_OWNER_EMAIL` | **S** (personal) | You. On this tenant you can see everything and change settings, and you cannot approve. |
| `WH_CLIENT_NAME`, `WH_CLIENT_EMAIL` | **S** (personal) | The client: the one who approves. Must not be your own address. |
| `WH_REQUIRE_MEMBER` | | `1`. Every call must say who is signed in. The service will not start without it. |
| `WH_PROPERTY_MODE` | | Leave unset (dry run), or `dry_run`. **Do not set `live` yet.** In dry run nothing can be sent and no mailbox is built. |
| `DATABASE_URL_ADMIN` | **S** | The NEW Postgres service's owner URL (its private one). |
| `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_NAME` | | The NEW Postgres service's private host, port and database name. |
| `WH_DB_PASSWORD_AGENT`, `WH_DB_PASSWORD_GATEWAY`, `WH_DB_PASSWORD_UI` | **S** | The three new passwords. |
| `WH_API_TOKEN` | **S** | The new token. |
| `WH_TRUST_PROXY` | | `1`. |

**Do not set on a client's service** (it refuses to start if it finds any, and names which): `TEST_MAILBOX_ADDRESS`, `TEST_MAILBOX_APP_PASSWORD`, `GMAIL_OAUTH_REFRESH_TOKEN`, `MAIL_TRANSPORT`, `GOOGLE_PLACES_API_KEY`, `COMPANIES_HOUSE_API_KEY`, `AGENT_REACH_BIN`, `POSTHOG_PERSONAL_API_KEY`, `POSTHOG_PROJECT_ID`, `POSTHOG_HOST`, `WH_BOOTSTRAP_CONFIG`, `WH_OUTREACH_SETTINGS_PATCH`, `WH_OUTREACH_ENABLED_TYPES`, `WH_ENQUIRY_RUNG`, `WH_REQUEUE_UNSENT_SINCE`, `WH_CLEAR_STOP`, `WH_REDRAFT_CARDS_SINCE`, or any `ANTHROPIC_API_KEY...`. If Railway offers to share variables across services, decline.

Deploy it. In its log, look for these lines:

```
bootstrap: 28 migrations applied, 3 logins set, tenant ready (property client: one Property room, the client approves)
members of this tenant: owner <uuid>, client <uuid>
property: DRY RUN. Nothing can be sent or posted: a yes is recorded and that is all. No mailbox is built.
white-house-runner listening on 0.0.0.0:<port> (API v1 on)
```

**Copy the two member ids from the second line.** They are ids, not secrets. If instead you see `NOT STARTED:` or `BOOTSTRAP FAILED`, the line says which variable is wrong or should not be there.

Check: `GET /health` on the new service answers `{"status":"ok"}`. `GET /v1/house` with its token and no member answers 401.

### 3a. The image: build the client's service from `Dockerfile.client`

**Before the first deploy of the client's service**, set its Dockerfile path to `Dockerfile.client` (Settings, Build). That image has none of your `businesses/`, `agents/` or `skills/` folders. A client's service built from the ordinary `Dockerfile` does not start: it says `NOT STARTED: ... the owner's folders are in this image`. The detail, and what has not been verified, is in "The client's service is built from `Dockerfile.client`" near the end of this file.

### 4. The site (Vercel): new variables, then one redeploy

| Variable | | What it is |
|---|---|---|
| `HOUSE_SESSION_SECRET` | **S** | Already set. Leave it. Sessions made before this deploy stop working by themselves (see below). |
| `HOUSE_OWNER_TENANT` | | Your own tenant's slug (`salekh`). Optional when it is `salekh`. |
| `HOUSE_MEMBERS` | **S** (personal) | One line of JSON: you, once for each tenant you may open. See below. |
| `WH_RUNNER_URL`, `WH_API_TOKEN` | **S** (the token) | Already set: your own runner. Leave them. |
| `WH_RUNNER_URL_<SLUG>` | | The client's runner's public address (https, no trailing path). |
| `WH_API_TOKEN_<SLUG>` | **S** | The client's runner's `WH_API_TOKEN`. |
| `HOUSE_FROM_EMAIL` | | Optional. The address sign-in links come from. Otherwise `CONTACT_FROM_EMAIL` is used. |
| `RESEND_API_KEY` | **S** | Already set. Sign-in links go through it. |

`HOUSE_MEMBERS` is a JSON list. Each entry is one person on one tenant: their email, the tenant's slug, **their member id in that tenant's database**, and `owner` or `client`:

```
[{"email":"<you>","tenant":"salekh","member":null,"role":"owner"},
 {"email":"<you>","tenant":"<client slug>","member":"<the owner id from the client runner's log>","role":"owner"}]
```

- For your own tenant the member may be `null`: your own runner does not ask who is signed in. For the client's tenant it must be the owner id from that runner's log.
- **Do not put the client in `HOUSE_MEMBERS`.** The client signs up on the page and you approve them (step 5). That way letting someone in, or taking them out, needs no redeploy.
- If the JSON cannot be read, nobody can sign in. It never falls back to anything. Check it with a JSON checker before saving.

The site refuses to treat a client's runner address or token that equals your own as valid. Each tenant must have its own.

Redeploy the site. **You will be signed out once**: sessions from before this change carried no identity, so they are no longer accepted. Sign in again at `/house/sign-in` with your email address. That is the safer of the two choices and needs no secret to be changed.

Check: you can sign in and your house opens as before. `/house/property` shows an "Owner" strip with "Open <client slug>".

### 5. Let the client in

1. Ask the client to go to `/house/sign-in`, type their name and email address, and open the link they are sent. They then see "Your account is being set up" and nothing else.
2. You: open `/house/accounts`. Their address is there, "Waiting for you" (it says "Has not opened the link" until they have). Type the client's tenant slug and **the client member id from the client runner's log**, and press Approve.
3. The client signs in again. Their room opens.

To take someone out: Revoke, on the same page. Their very next request is refused. Nothing is redeployed.

### 6. Load their list

At `/house/property`, press "Open <client slug>". In the Owner strip: choose the list file (`list.json`), type a version (for example `list_v1`), press "Load the list". It says how many houses were loaded. Only you can do this.

### 6a. Load their leads (added 3 Dec 2026)

The leads are thousands of houses, too many for the page's file box: they are loaded by a script, from your own machine, straight to the client's runner. From `white-house/runner`, after `npm run build`:

```
WH_API_TOKEN=<the client's runner's token> npm run import-leads -- --file <leads.json> --version leads_<date> \
  --url https://<the client's runner's address> --member <the owner id from the client runner's log> --allow-remote
```

- **Put the token in the environment for that one command and nowhere else.** It is never printed.
- Without `--allow-remote` the script refuses any address that is not this machine: try it first against a local runner, where the flag is not needed.
- It sends 2,000 leads a call under the one version, marks the version complete (a lead the file no longer names is then "no longer on the list": kept, shown as such, and never written to), reads the counts back and says whether they match the file. It exits 1 if they do not. `--no-complete` loads without taking anything off the list.
- A new file is a new `--version`. The client is told once, by the "new houses" notice, how many leads are new.
- The short list (step 6) is unchanged by this and is loaded as before. A house on both is one house.

**Before letters go out by the hundred in live mode**: the daily cap `letters_per_day` is seeded at 5 (a placeholder, see DECISIONS CT9). A batch of letters approved with one yes posts only that many a day; the rest keep their yes for a day and then need a new one. Set the cap to what you mean it to be before going live. In dry run the cap does not come into it: nothing is posted.

### 7. Before telling the client it is ready

- Sign in as yourself, open the client's room, and read three deal sheets against the printed list.
- Confirm the bar at the top says "Dry run: nothing is sent".
- On your own machine: `npm test` in `white-house/runner`, `npm run test:house` at the repository root, and `node e2e/house-local.mjs` (see the top of that file). All three should pass. The last one runs the whole path locally with two runners and the site.
- After deploy, repeat by hand what the isolation tests do: signed in as the client (ask them, or use a second address of your own approved onto a throwaway tenant), `/house` and `/house/accounts` must not open, and the client's room must show only their houses.

## What is deliberately not on yet

- **Sending.** `WH_PROPERTY_MODE` stays unset. Before `live`: the client completes their mailbox's consent screen themselves (below), a data processing agreement is in place, and you say yes. Switching to live never sends anything approved in dry run: each must be approved again.
- **Letters.** No post provider and no title provider exist. Letters can be drafted and approved in dry run; none can be posted. The privacy wording is a marked placeholder until you supply it (`POST /v1/property/letter-wording`, or ask for a page for it).
- **Buying titles.** No route, no provider, no money cap seeded.

## The client's mailbox, for later (not needed for dry run)

`WH_CLIENT_MAIL_PROVIDER` on the client's service chooses `gmail` (the default) or `microsoft`. In both cases `OWNER_MAIL_ADDRESS` **on the client's service** is the CLIENT's address (the service holds one tenant, and its mailbox is the only one there).

The client never gives anyone a password. On your Mac, in `white-house/runner`:

```sh
npm run build
npm run mail-consent -- begin google      # or: begin microsoft
```

It prints an address. Send it to the client. They open it in their own browser, signed in to the mailbox the emails will go from, read what is asked, and say yes. Their browser then shows "cannot connect" (it was sent to an address on their own machine where nothing listens). That is expected. They copy the whole address from the address bar and send it back to you. Within the hour:

```sh
npm run mail-consent -- finish "<the address they sent back>"
```

It writes the refresh token into `runner/.env.railway` without printing it. Copy it to the client's service. What the client sends back is useless to anyone else: it cannot be exchanged without the half that stayed on your Mac.

### Google (the client uses Gmail or Google Workspace)

Your side, once, in the Google Cloud project you already have:

1. OAuth consent screen: add the scopes `.../auth/gmail.send` and `.../auth/gmail.metadata`. **Not** `gmail.readonly`: a client's mailbox is never read.
2. Either add the client's address as a **test user**, or set the app's publishing status to **In production**. While it is "Testing", **a refresh token stops working after 7 days** and the client would have to consent again each week. In production it can stay unverified for these scopes; Google then shows the client an "unverified app" page first.
3. The OAuth client is the Desktop one you have. Its id and secret go on the client's service as `OWNER_GMAIL_OAUTH_CLIENT_ID` and `OWNER_GMAIL_OAUTH_CLIENT_SECRET`.

On the client's service: `OWNER_MAIL_ADDRESS`, `OWNER_GMAIL_OAUTH_CLIENT_ID`, `OWNER_GMAIL_OAUTH_CLIENT_SECRET`, `OWNER_GMAIL_OAUTH_REFRESH_TOKEN`.

What the client's screen will say it is asking for (from Google's documentation as I know it; **check it against the real screen the first time** and correct `CONSENT_SCREENS` in `src/mail-consent.ts`):

- "Send email on your behalf"
- "View your email message metadata such as labels and headers, but not the email body"

It cannot read the words of any email, search the mailbox, or delete or change anything.

### Microsoft (the client uses Microsoft 365 or Outlook)

Your side, once, in the Microsoft Entra admin centre:

1. **App registrations, New registration.** Supported account types: accounts in any organisational directory and personal Microsoft accounts (or narrower, if you know the client's kind).
2. **Authentication, Add a platform, Mobile and desktop applications.** Redirect address: `http://localhost`. Allow public client flows: yes.
3. **API permissions, Add, Microsoft Graph, Delegated:** `Mail.Send`, `Mail.ReadBasic`, `offline_access`. Nothing else. **Not** `Mail.Read` or `Mail.ReadWrite`.
4. The application (client) id is `MS_OAUTH_CLIENT_ID`. A public client has no secret. If you register it as a confidential client instead, its secret is `MS_OAUTH_CLIENT_SECRET`.

On the client's service: `WH_CLIENT_MAIL_PROVIDER` = `microsoft`, `OWNER_MAIL_ADDRESS`, `MS_OAUTH_CLIENT_ID`, `MS_OAUTH_REFRESH_TOKEN`, and optionally `MS_OAUTH_TENANT` (default `common`) and `MS_OAUTH_CLIENT_SECRET`.

What the client's screen will say (from Microsoft's documentation as I know it; **check it against the real screen**):

- "Send mail as you"
- "Read your basic mail" (that a message exists, without its body or attachments)
- "Maintain access to data you have given it access to"

If the client's organisation does not let people consent for themselves, the screen says an administrator's approval is needed: their IT has to approve the app.

**Not verified against Microsoft.** The transport is tested against a stub only. Watch the first real send: (1) whether the read-back confirms it (if Exchange replaces the message's id, the read-back says "not confirmed", and the gateway then drops that action to recommend-only until you raise it again); (2) Microsoft issues a new refresh token on each use and the token in the variable is not replaced by itself, so expect to repeat the consent within about 90 days unless that is built.

## Added later on 2 Dec 2026: the client's image, the site's address, and the pre-flight

### The client's service is built from `Dockerfile.client`

This closes the gap noted at step 3a. `white-house/Dockerfile.client` builds the same runner **without** `businesses/`, `agents/`, `skills/` and `CLAUDE.md`. Its last build step prints what is in the image and stops the build if any of those is there (look for `client image check passed` in the build log).

On the client's runner service in Railway: **Settings, Build, Dockerfile path: `Dockerfile.client`** (root directory still `white-house`). Leave your own service on `Dockerfile`.

The runner checks again at start. A client's service that finds any of those folders beside it does not start, and says `NOT STARTED: ... the owner's folders are in this image (...). Build it with Dockerfile.client`. So the wrong image cannot serve a client.

**Not verified by a build:** Docker was not running on the Mac this was written on, so `Dockerfile.client` has not been built here. It is the owner's Dockerfile with four COPY lines taken out and one check added, and a test reads the file to confirm exactly what it copies. The first Railway build is the first real one: read its log.

### The site's own address

| Variable (on the site) | | What it is |
|---|---|---|
| `HOUSE_SITE_URL` | | Optional. The address sign-in links are built on. Unset: `https://www.salekhventures.com`. It must be a plain `https://` address with no path; anything else is ignored and the default is used. |

### Before inviting a client: the pre-flight

After everything above is deployed and the client has been approved (step 5), run this on the Mac, from the repository root:

```sh
npm run test:house        # once: it compiles the site's own sign-in code, which the pre-flight uses
PREFLIGHT_SITE_URL=... PREFLIGHT_OWNER_RUNNER_URL=... PREFLIGHT_CLIENT_RUNNER_URL=... \
PREFLIGHT_OWNER_TOKEN=... PREFLIGHT_CLIENT_TOKEN=... PREFLIGHT_SESSION_SECRET=... \
PREFLIGHT_CLIENT_EMAIL=... PREFLIGHT_CLIENT_TENANT=... PREFLIGHT_CLIENT_MEMBER=... \
node e2e/preflight.mjs
```

Type the values into the terminal for that one command (a leading space keeps it out of the shell's history in most setups); do not put them in a file. Optional: `PREFLIGHT_VARIABLE_NAMES` is a file holding the NAMES of the variables set on the client's service, one per line, and they are checked against the list of the owner's.

It prints one line per check, `PASS` or `FAIL`, and ends with a count. It checks that each runner refuses the other's token, that the client's runner will not act for nobody, that it is a client's service in DRY RUN with no mailbox connected, that it has nothing of the owner's, that with a real client session the site opens the client's room and answers "not found" for every one of the owner's paths, that a tampered session is refused, and that a new sign-up is pending and reaches nothing.

**It is safe against the live addresses.** It reads, and it makes one change: one throwaway pending sign-up (at `preflight.invalid`, which can receive nothing and is sent nothing), which it then revokes. It leaves that one revoked row in your sign-ups list. It never prints a token, the secret or a session.

Invite the client only when every line says PASS.

## Added 2 Dec 2026 (night): notices to the client, and sending without asking

### New variables on a client's runner (all optional)

| Variable | | What it is |
|---|---|---|
| `NOTIFY_RESEND_API_KEY` | **S** | A key for the mail service the site already sends sign-in links through, used ONLY to email the client a count and a link when something happens in their room. Make a separate key for this service, one that can send and do nothing else if the mail service offers that kind; do not reuse the site's. Unset: no notice is sent, and each one that would have gone is written down as `no_sender`. |
| `NOTIFY_FROM_EMAIL` | | Who those emails come from, for example `The White House <house@your-domain>`. Needed with the key. |
| `WH_HOUSE_URL` | | Where the client's room is on the site, for the link. Unset: `https://www.salekhventures.com/house/property`. Must be a plain https address or the service does not start. |

The start-up log says which it is: `notices to the client: a sender is set up` or `notices to the client: none will be sent (...)`.

**Not verified:** no notice has been sent to a real mailbox. The request the runner makes is tested against a faked mail service only. Send yourself one (load a list on a test tenant whose client address is yours) before relying on it.

### Sending without asking

Nothing to deploy and nothing to switch on: it is the client's own setting (Settings, in their room), it is off, and it cannot be turned on in dry run. In live mode it still cannot be turned on until the client's mailbox is connected and the client has saved or confirmed the wording, set a daily limit and said which houses. Letters also need the privacy wording, a post service and a title service (there is neither yet), both limits, and ten letters posted by hand. So today the letter switch cannot be turned on by anyone.

The runner looks once a minute for anything due to go and for notices that are due. A standby does neither.

The pre-flight now also checks that nothing is set to go without asking and that nothing is stopped.

## Done on 4 Dec 2026: the first client's service (Mike)

Carried out from this branch at commit 85adfaf, by the steps above:
- Owner's runner redeployed (`1 migrations applied`: 0029).
- New Postgres service `Postgres-8il1`; new runner service `runner-mike`, variables as in step 3 with the database values as references to that Postgres service, `RAILWAY_DOCKERFILE_PATH=Dockerfile.client`, `WH_PROPERTY_MODE=dry_run`. Its log: `29 migrations applied`, the DRY RUN line, listening. Address `https://runner-mike-production.up.railway.app`. `/health` ok; `/v1/house` 401 with its token and no member.
- Site: `HOUSE_MEMBERS`, `WH_RUNNER_URL_MIKE`, `WH_API_TOKEN_MIKE` added (Production). A push to main did not start a build; the site was deployed with `vercel --prod` from the branch.
- Leads: 14,677 loaded as `leads_2026-12-04`, counts match the file. Area label set to "North West".
- NOT done: backups switched on for `Postgres-8il1`; the pre-flight (it needs the session secret and an approved client); steps 5 and 7 (the client signs up, the owner approves and reads the room).


---

# The owner's own desk  (added 5 Dec 2026)

The owner's own Property room, for sourcing. It is set up exactly as a client's service above (its own Postgres service, its own runner service built from `Dockerfile.client`, its own token and passwords), with these differences:

| Where | What |
|---|---|
| The desk's runner | `WH_PROPERTY_DESK` = `1`. **Do not set `WH_CLIENT_NAME` or `WH_CLIENT_EMAIL`**: a desk has no client and refuses to start with either. Its log says `tenant ready (the owner's own desk: one Property room, no client, the owner decides and approves)` and names one member, the owner. |
| The site | `HOUSE_DESK_TENANT` = the desk's slug. `HOUSE_MEMBERS` gains the owner on that tenant with the owner id from the desk runner's log, role `owner`. `WH_RUNNER_URL_<SLUG>` and `WH_API_TOKEN_<SLUG>` as for a client. |

With that, the owner on the desk's tenant is given the client's own routes too (Interested, Pass, the yes, the settings, the wording), the desk's list and the grade. On every other tenant nothing changes. Leads are loaded with `npm run import-leads` as for a client, with the owner id from the desk runner's log. `e2e/desk-local.mjs` runs the whole path locally.

Migration 0030 (`property_grades`) is applied by any runner started from this branch; a runner left on an older build is unaffected, and is simply never asked for the desk's routes.

## Done on 6 Dec 2026: the owner's own desk

Carried out from this branch at commit ca204cf, after the owner's yes to the two new services:
- New Postgres service `Postgres-l691`; new runner service `runner-desk` (variables as for a client's service, with `WH_PROPERTY_DESK=1`, slug `desk`, no client variables, `RAILWAY_DOCKERFILE_PATH=Dockerfile.client`, `WH_PROPERTY_MODE=dry_run`). Its log: `30 migrations applied`, "the owner's own desk", one member (the owner), DRY RUN, listening. Address `https://runner-desk-production-fa6a3060.up.railway.app`. `/health` ok; `/v1/house` 401 with its token and no member.
- Leads: 4,237 loaded as `leads_2026-12-05`, counts match the file; area set to "Sourcing desk"; the desk lists 109 houses.
- Site: `HOUSE_DESK_TENANT=desk`, `WH_RUNNER_URL_DESK`, `WH_API_TOKEN_DESK` added and `HOUSE_MEMBERS` given a third entry (the owner on `desk`); deployed with `vercel --prod`. The owner's and the first client's runners were not redeployed (still on the build before migration 0030; nothing asks them for the desk's routes).
- A slip, put right before the deploy: a script step that failed was followed by the removal of `HOUSE_MEMBERS`, so the list was rebuilt from what is known (the owner on `salekh`, `mike` and `desk`) and checked with the site's own reader before it was set again. Any entry added by hand since 4 Dec would have been lost: there was none on record.
- NOT done: a look at the live room signed in as the owner (it needs his own sign-in link). Backups for `Postgres-l691`: done 10 Dec 2026, see "Desk database backups" below.

## Quick checks on the desk  (added 7 Dec 2026)

Migration 0031 (`property_checks`) is applied by the desk's runner on its next start from this branch. The site gains one route for the owner on the desk (`POST v1/property/houses/:id/checks`); the read-back `GET /v1/property/checks` is never forwarded by the site. Deploy the runner first, then the site: a site ahead of its runner shows the Desk as before and its quick-check answers fail with "not found" until the runner is up. Answers are read back with `strategy/property/clients/desk/pull_checks.sh` (token from `white-house/.env.railway.desk`, never printed) into `clients/desk/leads/checks_answers.json`. `e2e/desk-local.mjs` runs the whole path locally.

## Desk database backups  (added 10 Dec 2026)

**What runs.** worker-desk takes a `pg_dump` of the desk's database (`Postgres-l691`) every night at 00:45 Europe/London, before the 01:30 nightly reloads the desk (it catches up until noon if the worker was down). Script: `strategy/property/clients/desk/backup_db.sh` (on the worker volume; push after a change). Custom format, compressed: about 6 MB for 31,000 houses. Beside each dump, `desk_<date>_<time>.counts.txt` holds the exact row count of every table. The dump is read back (`pg_restore --list`) before it is kept. The worker keeps the newest 3 in `/data/property/backups/desk/` (volume is small). It will not start with less than twice the last dump plus 300 MB free.
- The database address reaches the worker as the Railway reference variable `DESK_DATABASE_URL=${{Postgres-l691.DATABASE_URL}}` (private network). `start.sh` writes it to `/run/desk_db.env` (root only, off the volume, so `worker.sh pull` cannot fetch it) and takes it out of the jobs' environment. The image carries `postgresql-client-18` from the PostgreSQL apt repository (the server is 18.7; an older pg_dump refuses it).
- By hand: `sh clients/desk/worker.sh backup` (back up now), `sh clients/desk/worker.sh status` (shows `backups` and `last_backup_queued`).

**The Mac copy.** LaunchAgent `com.salekh.desk-backup-pull` (source `strategy/property/deploy/mac/`) runs `worker.sh backups` daily at 08:30 (on wake if asleep): copies the dumps into `strategy/property/backups/desk/` (git-ignored), keeps 14 days there. Its log: `strategy/property/backups/mac_pull.log`.

**Restore tried, 10 Dec 2026.** The first dump (`desk_2026-12-10_1044.dump`) was restored into a throwaway local Postgres 18 (`pg_restore --no-owner --no-privileges`): no errors, all 50 tables' row counts equal to the counts taken at dump time, and equal to the live database queried afterwards (properties 30,971, on the list 30,446, events 108, lead imports 15, notices 9, members 1, migrations 31); a checksum over every property row (id, lead, rating) identical live and restored.

**To restore for real (only with the owner's say-so; never over the live database without it).** Restore into a new database first and check it: `createdb desk_check; pg_restore -d desk_check --no-owner --no-privileges <dump>`, compare with the `.counts.txt`. To put it back on Railway: stop `runner-desk`, restore into a fresh database on `Postgres-l691` (or a new Postgres service) with `pg_restore --clean --if-exists` from a shell that reaches it (e.g. `railway ssh --service worker-desk`, which has pg_restore and the address), then start `runner-desk`, which reapplies its logins and grants at start. The dump holds no roles (their passwords are not copied anywhere).

**Railway's own volume backups: not switched on.** The Railway CLI (4.30) has no backups command; the docs say they are set in the dashboard. Railway does them as snapshots of the volume (daily kept 6 days, weekly kept 27 days, monthly kept 89 days), billed as volume storage ($0.15/GB/month on the changed data only). Steps for the owner: railway.com → project `white-house` → service `Postgres-l691` → the Backups tab → Edit schedule → tick Daily and Weekly → Save; then "Back up now" once and check it appears. A Railway restore swaps the service onto a new volume and is staged for review: do not deploy a staged restore on the live desk without meaning to. If the tab says backups need a higher plan, the nightly dump above is the backup.
