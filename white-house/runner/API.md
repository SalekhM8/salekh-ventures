# Runner HTTP API, version 1

The contract between the runner and the house UI. The browser never calls the runner: the site's server calls it with a token and passes the result on.

Every request carries `Authorization: Bearer <WH_API_TOKEN>`. Without it the answer is 401. In local development the runner listens on 127.0.0.1 only. All bodies are JSON.

Room ids are `<business>:<department>`, for example `salekh-ventures:data`. Business ids: `roots`, `mastore`, `twilight`, `salekh-ventures`. Department ids: `data`, `ads`, `creative`, `customer-relations`, `engineering`, `research`.

> **Changed 16 Nov 2026 (deployment).** `GET /health` needs no token and answers `{"status":"ok"}` and nothing else. After ten requests with a wrong or missing token from one address in five minutes, further ones from that address are answered `429 {"error":"too_many_attempts"}` with a `Retry-After` header; a request with the right token is always let through. On a standby runner (`WH_ROLE=standby`), `POST /v1/rooms/:roomId/run` and a decision on an enquiry approval answer `409 {"reason":"standby"}`.

## GET /v1/house

Everything the house needs to draw itself. The UI polls this (about every 1.5 seconds). Nothing in it may contain personal data: log text and task text are the fixed summaries from the event stream.

```json
{
  "generatedAt": "2026-11-12T19:40:00.000Z",
  "killSwitch": { "global": false, "floors": [] },
  "rooms": [
    {
      "id": "salekh-ventures:data",
      "business": "salekh-ventures",
      "department": "data",
      "state": "idle",
      "task": "Nothing assigned",
      "pendingApprovalId": null,
      "proposal": null,
      "log": [{ "id": "evt_1", "at": "2026-11-12T19:39:10.000Z", "kind": "started", "text": "Run started" }],
      "outputs": [{ "id": "out_1", "at": "2026-11-12T19:39:40.000Z", "title": "Daily read", "runId": "run_1", "score": null }],
      "costTodayGbp": 0.04,
      "budgetTodayGbp": 1.5
    }
  ],
  "handoffs": [{ "id": "evt_9", "from": "chief", "to": "salekh-ventures:data", "at": "2026-11-12T19:39:09.000Z" }]
}
```

- `state` is one of `idle`, `working`, `waiting`, `done`, `failed`, `handoff`.
  - `working`: a run is in progress.
  - `waiting`: an approval for this room is pending. `pendingApprovalId` is set and `proposal` is `{ "title": string, "reason": string, "actionType": string, "rung": number, "expiresAt": string, "undoable": boolean }`.
  - `done`: the last run finished within the last 60 seconds.
  - `failed`: the last run failed and has not been acknowledged.
  - `handoff`: this room handed work on within the last 10 seconds.
  - otherwise `idle`.
- `log`: the last 14 events for the room, oldest first.
- `outputs`: the last 6 finished pieces of work, newest first.
- `handoffs`: handoffs and briefs from the last 30 seconds, so the UI can draw them once each (it remembers ids it has drawn).
- A room appears for every department registered on an active floor, whether or not it has ever run.

## GET /v1/outputs/:id

`{ "id", "roomId", "runId", "at", "title", "body" }` where `body` is the work itself as Markdown. 404 if unknown.

## POST /v1/outputs/:id/score

Body `{ "score": 1-10, "note": string? }`. A score under 9 without a note is refused with 422. Stores the score, and when under 9 creates a proposed memory note for that department (BRIEF.md section 10). Answers `{ "ok": true }`.

## POST /v1/approvals/:id

Body `{ "decision": "approve" | "reject" }`. Recorded as the tenant's owner. On approve the gateway carries out exactly the stored payload. Answers `{ "status": "approved" | "rejected" | "expired" | "voided" | "refused", "reason": string? }`.

> **Added 16 Nov 2026 (test enquiries).** For an approval whose action is `enquiry.send_email`, "approved" means the yes is recorded. The enquiry is then sent by the runner in turn, with a gap between sends (default 90 seconds) and within the day's allowance, so it may not have gone when this answers. `voided` with reason `payload_changed` means what would be sent is no longer what was shown: nothing is sent.

## GET /v1/rooms/:roomId/approvals  (added 16 Nov 2026)

The approvals waiting in one room, oldest first. Answers 404 for an unknown room.

```json
{ "approvals": [ {
  "id": "uuid", "payloadHash": "64 hex characters", "expiresAt": "ISO time", "actionType": "enquiry.send_email",
  "enquiry": { "business": "name", "town": "place or null", "purpose": "prospect | rival", "to": "address", "subject": "text", "body": "text" }
} ] }
```

`enquiry` is present only for `enquiry.send_email` and is exactly the stored payload: what is shown is what a yes sends. **This endpoint returns personal data on purpose** (a business's name and email address, and the message). It is the only one that does. `GET /v1/house` still carries none: there the room shows `state: "waiting"` and a task line with a count only, for example `"12 enquiries waiting for your yes"`. Do not cache or log this response.

## GET /v1/rooms/:roomId/enquiries?since=  (added 17 Nov 2026)

What was sent from one room, newest first. `since` is an ISO date and time; without it, the last seven days. At most 500. Answers 404 for an unknown room and 422 for a `since` that is not a date.

```json
{ "enquiries": [ {
  "id": "uuid", "business": "name", "town": "place or null", "kind": "clinics | solicitors | ...", "purpose": "prospect | rival",
  "to": "address", "subject": "text", "body": "text", "status": "queued | proposed | approved | sending | sent | failed | rejected | expired",
  "proposedAt": "ISO time", "sentAt": "ISO time or null", "withoutApproval": true
} ] }
```

`withoutApproval` is true for an enquiry that went (or is queued to go) at rung 3, with nobody's yes. **Like the approvals list, this returns personal data on purpose** and must not be cached or logged. When test enquiries are at rung 3 there is nothing to approve: the room is not `waiting`, the approvals list is empty, and each shortlist opens with how many were sent without asking.

## POST /v1/prospects/:prospectId/outcome  (added 18 Nov 2026)

What happened when Salekh telephoned a business from the call list. Body:

```json
{ "outcome": "no_answer | call_back | interested | meeting_booked | not_interested | wrong_person", "note": "text, optional, at most 1000 characters", "followUpOn": "YYYY-MM-DD, optional" }
```

`followUpOn` is allowed only with `call_back` or `interested`. Answers `{ "ok": true }`; 404 for a prospect that is not known (or not an id); 422 with a `reason` for anything else wrong. Append only: each call adds a record and none is changed or removed, so the history is kept. `not_interested` also suppresses the business for good, by its website, company number, name and postcode, and every address it was written to or publishes: it is never sent an enquiry again and never found again. Each recording writes one event with the fixed summary "A call outcome was recorded" and no payload. **The note is personal data** (it may name the person spoken to): it is never in an event or in `/v1/house`.

## GET /v1/rooms/:roomId/calls  (added 18 Nov 2026)

Every business in the room that has a shortlist card or any recorded call, newest shortlisted first. 404 for an unknown room.

```json
{ "calls": [ {
  "prospectId": "uuid", "name": "business name",
  "latest": { "outcome": "call_back", "note": "text or null", "followUpOn": "YYYY-MM-DD or null", "at": "ISO time" },
  "history": [ { "outcome": "...", "note": "...", "followUpOn": "...", "at": "..." } ]
} ] }
```

`latest` is null when no call is recorded; `history` is newest first. **Personal data on purpose** (the notes), like the approvals and enquiries lists: do not cache or log it.

> **Added 19 Nov 2026.** Each entry also has `"putBackAt": "ISO time or null"` (the owner put it back after its latest `not_interested`, and that still holds) and `"canPutBack": true | false` (its latest call is `not_interested`, it is not put back, and nothing the business itself did holds it off).

## POST /v1/prospects/:prospectId/put-back  (added 19 Nov 2026)

The owner undoes his own `not_interested`. Body: `{ "reason": "text, optional, at most 300 characters" }`. Answers `{ "ok": true, "lifted": n }`, the number of suppressions lifted (0 when it was already put back). 404 for an unknown prospect; 422 for a bad reason; 409 `not_after_this_outcome` when its latest call is not `not_interested`; 409 `they_asked_not_to_be_contacted` when the business, or any record of the same business, opted out, complained or bounced, or any of its keys is suppressed for anything but the owner's own call. The suppressions themselves are never changed (0019): a put-back is an append-only record that lifts only those the call list added. A later `not_interested` suppresses it again, and an opt-out after a put-back wins at once. Writes one event, "The owner put a business back on the call list", with no name.

Call notes and the words of finished follow-up emails are blanked once a business has had no new call or follow-up for 12 months (`WH_NOTES_KEEP_MONTHS`, 1 to 120), once a day (0020). Outcomes, dates, and that an email was sent and to which address are kept.

> **Added 18 Nov 2026 (follow-up emails).** The outcome body may also carry `"followUpTo": { "name": "text, optional", "email": "address" }`, allowed only with `interested`, `call_back` or `meeting_booked`; an address that does not look like one answers 422 and nothing is recorded. After one of those three outcomes WITH a note, a follow-up email is drafted in the background (one model call, a few seconds): see the follow-up routes below. The answer is still `{ "ok": true }`. Without `followUpTo` the draft has no recipient: the system never takes an address from anywhere else.

Each card in a Shortlist's Markdown carries its business's id on the line after its heading, as `<!-- prospect:<uuid> -->` (an HTML comment, not shown), and opens its profile with `- Estimated leak: £400 to £9,000 a month (estimate)` or `- Estimated leak: no figure (<why>)`. The output's `data.cards[]` has `prospect_id`, `estimated_leak` (`{ low, high, basis: "own_price" | "nearby_median" | "kind_median", workings }` or null) and `no_leak_reason`. Shortlists written before 18 Nov 2026 have neither line.

## Follow-up emails after a call  (added 18 Nov 2026)

A follow-up is sent, if at all, from the OWNER's mailbox (`OWNER_MAIL_*`, never the test mailbox) as the action `followup.send_email`: rung 2 (each needs a yes) unless the owner has chosen rung 3 (sent without asking), at most `followups_per_day` a day (seeded 20), never two to one business within 24 hours, never to a business that is suppressed or whose latest call says not interested, nothing while the kill switch is set. **Every route here returns or takes personal data on purpose** (who it is to and what it says): do not cache or log it. Nothing of it is in `/v1/house` or in any event; the house shows a count only, for example `"1 follow-up email waiting for your yes"`.

### GET /v1/rooms/:roomId/followups

The room's follow-ups, newest first: every one still open, and any other changed in the last 30 days. 404 for an unknown room.

```json
{
  "followups": [ {
    "id": "uuid", "prospectId": "uuid", "business": "name",
    "status": "draft | waiting_for_you | approved | sending | sent | failed | not_sent",
    "outcome": "interested | call_back | meeting_booked | null",
    "to": { "name": "text or null", "email": "address" },
    "subject": "text", "body": "text", "problems": ["what the checks found wrong"],
    "payloadHash": "64 hex characters, or null without a recipient",
    "createdAt": "ISO", "updatedAt": "ISO", "sentAt": "ISO or null", "from": "address it went from, or null",
    "copiedAt": "ISO or null", "reason": "why it was not sent or is held, a fixed code, or null"
  } ],
  "rung": 2,
  "ownerMailbox": { "configured": true, "address": "hello@... or null" },
  "drafting": ["prospect ids being drafted for just now"]
}
```

- `to` is null until Salekh gives a recipient; such a follow-up cannot be sent at any rung.
- `draft`: not waiting for anyone (no recipient, a check failing, edited at rung 3, or a yes that ran out). `waiting_for_you`: waiting for a yes. `approved`: the yes is recorded and it has not gone, because no owner mailbox is connected (`reason: "no_mailbox"`: copy it and send it yourself) or the gateway held it back (`kill_switch`, `cap_exceeded`, ...; press Send again later). `failed`: the mail server was reached and the send failed: it may have gone, and it is not tried again. `not_sent`: `you_said_do_not_send`, `replaced_by_a_newer_draft`, `suppressed`, `not_interested`.
- The checks, made on every draft and every edit: under 180 words, signed `Salekh Mahmood, Salekh Ventures` on the last line, no `£`, `$`, `€`, `%` or "per cent", no link, web address or email address in it, a recipient that is an email address. The model's own draft is also held to: no promise, no claim that it is already connected to their systems, ends with the ask for a 20-minute call this week, no number not in the facts, and the stored test result stated as stored.

### POST /v1/followups/:id

Body, any of: `{ "subject": "text", "body": "text", "to": { "name": "text?", "email": "address" } | null, "copied": true }`. Only while it is `draft`, `waiting_for_you` or `approved` (409 otherwise). The checks run again. **A change to the subject, the message or the address voids a yes, or the wait for one** (the approval becomes `voided`, reason `payload_changed`): it is a draft again, and at rung 2, if it passes, it is put to wait for a yes on what it now says, with a new `payloadHash`. An edit never sends anything, at any rung. `copied: true` notes that Salekh copied it to send himself (no change to what would be sent). Answers `{ "followup": { ... } }`; 422 for a bad field.

### POST /v1/followups/:id/decision

Body `{ "decision": "send" | "dont_send", "payloadHash": "the hash shown (needed with send)" }`. Answers 200 `{ "status": "...", "reason": "..."? }` with the follow-up's status afterwards, or 409 `{ "reason" }` when nothing could be done: `no_recipient`, `payload_mismatch` (it is not what was shown), `fails_checks`, `sent_in_the_last_24_hours`, `no_mailbox` (at rung 3, nothing to approve and nothing to send it with), `already_sent`, or a gateway refusal before any yes (`kill_switch`, `cap_exceeded`, ...). `send` on a draft puts it to the gateway and records the yes in one step; with no owner mailbox it ends at `{ "status": "approved", "reason": "no_mailbox" }` and nothing is sent. An answer given to a follow-up's approval through `POST /v1/approvals/:id` goes through this same code.

### POST /v1/rooms/:roomId/followup-rung

Body `{ "rung": 2 | 3, "reason": "text, optional" }`. The owner's switch: 2 "ask me first", 3 "send without asking". Recorded as a new version of the rung, in the owner's name, with the reason (a fixed one when none is given). Answers `{ "rung": n }`; 422 for anything else. At rung 3 a follow-up with a recipient is sent as soon as it is drafted, inside the cap and every check; without a recipient it waits. Follow-ups already waiting for a yes when the rung rises keep waiting: nobody approves them on Salekh's behalf.

### POST /v1/prospects/:prospectId/followup

Body `{ "note": "text, optional", "to": { "name"?, "email" }? }`. Draft a follow-up (again) now, in the background: 202 `{ "ok": true }`. The latest call must be `interested`, `call_back` or `meeting_booked` (409 `not_after_this_outcome` otherwise), and there must be a note, this one or that call's (422 otherwise). A new draft sets aside any follow-up for the same business that has not gone, withdrawing its yes.

## POST /v1/approvals/batch  (added 16 Nov 2026)

Body `{ "decisions": [ { "id": "uuid", "decision": "approve" | "reject", "payloadHash": "as shown" } ] }`, 1 to 200 items. Each item goes through the same code as `POST /v1/approvals/:id`, one at a time, in the order given. Always answers 200 with one result per item, in the same order:

```json
{ "results": [ { "id": "uuid", "status": "approved | rejected | expired | voided | refused | not_found | invalid", "reason": "string, sometimes" } ] }
```

Send back the `payloadHash` that was shown: if it does not match, that item is `refused` with reason `payload_mismatch` and nothing is sent. A body that is not a list of 1 to 200 items answers 422.

## POST /v1/kill-switch

Body `{ "on": boolean }`. Global. Answers `{ "killSwitch": { "global": boolean, "floors": [] } }`.

## POST /v1/rooms/:roomId/run

Starts one run of that department now, if it has an agent, is in budget and the kill switch is off. 202 with `{ "runId" }`, or 409 with `{ "reason" }` (for example `no_agent`, `over_budget`, `kill_switch`, `already_running`, `no_api_key`).

## POST /v1/rooms/:roomId/acknowledge

Clears a `failed` state once Salekh has looked. Answers `{ "ok": true }`.

## POST /v1/ask

Body `{ "text": string, "answers": "instruction id, optional" }`. Salekh tells the Chief of Staff something in his own words (1 to 1000 characters), or answers a question it asked (`answers`: an instruction whose status is `needs_answer`, else 409 `not_waiting_for_an_answer`). Stored at once and answered 202 `{ "id" }`; one model call reads it in the background (the kill switch and the `chief-of-staff` daily budget apply, as to any run). Code then decides, from runner/src/chief/instructions.ts:

- a setting from the closed list (follow-ups ask first, pause a floor, a kind of business on or off, a place added or taken off): `proposed`. Nothing changes until his yes, below.
- "send follow-ups without asking" or "start a stopped floor": `not_done`, with where his own switch is. The Chief of Staff can never raise a rung or lift a stop.
- a change to code or behaviour: `waiting_engineering`, a ticket for a Claude Code session (`npm run tickets`, and `npm run tickets -- done <id> "<note>"`).
- unclear: `needs_answer`, with one question.

**Returns his own words on purpose** (here and below): nothing he typed is in `/v1/house` or in any event. A standby answers 409 `standby`.

## GET /v1/instructions

The last 30, newest first: `{ "instructions": [{ "id", "at", "said", "answers", "status", "restated", "department", "kind", "change", "question", "note", "updatedAt" }] }`. `status` is one of `reading`, `proposed`, `done`, `not_done`, `waiting_engineering`, `needs_answer`, `answered`. `change` is the change in plain words, when one is proposed or was made.

## POST /v1/instructions/:id

Body `{ "decision": "yes" | "no" }`, for a `proposed` change only (else 409 `not_waiting_for_a_yes`). A yes makes the change through the owner's own code path (the UI's role, in the owner's name, with the reason "asked for through the Chief of Staff"), checked again against the closed list. Answers `{ "instruction" }`.


---

# A client's tenant: who is signed in, and the Property room  (added 2 Dec 2026)

Everything below is for a runner started with `WH_TENANT_PROFILE=property-client`: one client, one database, one floor (`<tenant slug>-property`) with one room (`<tenant slug>-property:property`). On the owner's own runner none of the `/v1/property` routes exist: every one answers `404 {"error":"not_found"}`.

## Who is signed in: `x-wh-member`

With `WH_REQUIRE_MEMBER=1` (always, on a client's runner) every `/v1` request must carry, beside the token, the header `x-wh-member: <member id>`. It must be the id of an **active member of this runner's tenant**. A missing header, something that is not an id, an id nobody has, a member who is switched off, or another tenant's member all answer `401 {"error":"unauthorised"}`. The token is still checked first.

Everything the call does is then recorded in that member's name: an approval's `decided_by`, a decision's member, a change to a setting. Where only an owner may do something and the member is not one, the answer is `403 {"reason":"not_permitted"}`.

With `WH_REQUIRE_MEMBER` unset (the owner's runner today) the header is ignored and the API acts as the tenant's first owner, as before.

The site must set this header from the signed-in session, on its server, and never from anything the browser sends.

**On a client's tenant the owner has no approval rights.** An answer to an approval from the owner's member is `200 {"status":"refused","reason":"wrong_account"}` on `POST /v1/approvals/:id` (and in the batch), and `409 {"reason":"wrong_account"}` on the cards' own decision routes. Nothing changes and an `answer_refused` event is written.

| | The client (may approve) | The owner | A viewer |
|---|---|---|---|
| Read houses, drafts, summaries | yes | yes | yes |
| Import the list, read the decisions back, set the letter wording, lift the kill switch | no (403) | yes | no |
| Interested / Pass | yes | no (403) | no |
| Draft and edit an email or a letter, type an agent's details or the title details, add a suppression | yes | yes | no |
| Record a viewing, mark it done or cancelled | yes | yes | no |
| Set an offer's figure | yes | no (403 `only_the_client_sets_an_offer`) | no |
| Send / Don't send (the yes) | yes | no (`wrong_account`) | no |
| Set the kill switch | yes | yes | no |

## Dry run: `WH_PROPERTY_MODE`

`dry_run` unless it is exactly `live`; anything else stops the start. In dry run **nothing can be sent or posted**: no mailbox and no provider is built in the process, and the three Property actions are given connectors that hold nothing and refuse. A yes is still recorded, in the client's name, and is used up there and then: the email or letter becomes `approved_not_sent` with `reason: "dry_run"` and a `note` to show ("Dry run: this would have been sent from your mailbox. Nothing was sent.").

**Switching to live never sends something approved earlier.** The approval behind a dry-run yes is spent and can never be carried out. To send it, the client presses Send again in live mode: that is a new yes, through the gateway again. An answer through `POST /v1/approvals/:id` to a spent approval is `refused` (`already_used`): only the card's own decision route starts a new yes.

In live mode an approved email is sent at once from the client's own mailbox (the variables `OWNER_MAIL_ADDRESS` and `OWNER_GMAIL_OAUTH_*` on the client's service name the CLIENT's mailbox). With none connected it stays `approved` with `reason: "no_mailbox"`. There is no post provider yet, so in live mode an approved letter stays `approved` with `reason: "post_not_connected"`.

## The three actions

`property.send_agent_email` (cap `agent_emails_per_day`, seeded 5), `property.post_letter` (cap `letters_per_day`, seeded 5) and `property.buy_title` (cap `title_pence_per_day`, in pence, **not seeded**: with no cap the action is refused). Hard ceiling for all three: **rung 2**. Every one needs the client's yes, and no setting can change that. Their payloads are private: events carry a hash only. In `/v1/house` the room shows `state: "waiting"` with `proposal.reason` "Email to an estate agent" or "Letter to the owner of a house" and nothing about which house.

## POST /v1/property/import?version=list_v1

Owner only. The body is the list file itself (a JSON list, one object per house), or `{ "version": "list_v1", "houses": [ ... ] }`. Up to 1 MB (every other route keeps 64 KB). Checked whole before any of it is stored: `422 { "reason": "house 5: price_kind must be exactly \"asking\" or \"its value today\"" }` and nothing is imported.

- `price_kind` is exactly `asking` (on the market) or `its value today` (not on the market).
- The address is `a`, written `<address>, <postcode>`. A house is known by its address: importing the same list twice changes nothing; a later list updates what changed and adds what is new. **Nothing is ever deleted.**
- Optional `agent_name` and `agent_email` (together) for a house on the market. A house that is not on the market cannot have a `url` or an agent.
- An unknown field is refused.

Answers `{ "imported": { "total", "added", "changed", "unchanged", "onMarket", "offMarket" } }`. Writes one event with counts only.

## GET /v1/property/houses

```json
{
  "houses": [ {
    "id": "uuid", "address": "text", "postcode": "text", "market": "on | off",
    "price": 180000, "priceKind": "asking | its value today", "listingUrl": "https://... or null",
    "agent": { "name": "text or null", "email": "address", "source": "import | typed" },
    "listVersion": "list_v1",
    "sheet": { "the house's row from the list file, whole and unchanged": "..." },
    "decision": { "decision": "interested | pass", "reason": "text or null", "at": "ISO" },
    "open": [ { "type": "email | letter", "id": "uuid", "kind": "enquire | viewing | offer | null", "status": "draft | waiting_for_you | approved | sending" } ],
    "viewings": [ { "id": "uuid", "propertyId": "uuid", "at": "ISO", "how": "agent | open | owner", "status": "booked | done | cancelled", "recordedAt": "ISO", "closedAt": "ISO or null" } ]
  } ],
  "mode": "dry_run | live",
  "mailbox": { "connected": false, "address": null },
  "post": { "connected": false },
  "letterWording": { "supplied": false }
}
```

Ordered by the sheet's tier, then the list's own order. `agent` and `decision` are null when there is none. `viewings` is every viewing recorded for the house, in the order they happen (see Viewings, below); an empty list when there is none. **The deal sheet is drawn from `sheet` and nothing else**: profit, break-even, top price and the cost table are the file's own figures, to the pound; the runner does no sums on them.

## GET /v1/property/houses/:id

`{ "house": { ... as above, with its `viewings` ... }, "decisions": [ ... newest first ... ], "messages": [ ... ], "letters": [ ... ] }`. 404 for an unknown id (another tenant's house is unknown). **Personal data on purpose** (an agent's address, an owner's name and address, the words of emails and letters): do not cache or log it.

## POST /v1/property/houses/:id/decision

The client only. Body `{ "decision": "interested" | "pass", "reason": "text" }`. **A pass needs a reason** (422 without one; at most 1,000 characters). Append only: a change of mind is another row. Answers `{ "decision": { "decision", "reason", "at" } }`. A pass also sets aside every open email and letter for that house (`not_sent`, `house_passed`) and withdraws any yes or wait for one; nothing new can be drafted for it, and no new viewing recorded, until it is marked interested again. A viewing already booked is left as it is: a person cancels it. Writes one event with a fixed line ("The client passed on a house") and no payload.

## GET /v1/property/decisions

Owner only: the export for whoever makes the next list. `{ "decisions": [ { "propertyId", "address", "postcode", "listVersion", "decision", "reason", "at" } ] }`, newest first.

## POST /v1/property/houses/:id/agent

Body `{ "name": "text, optional", "email": "address" }`, or `{}` to clear. Only for a house on the market (409 `not_on_the_market`). Answers `{ "house": { ... } }`. The agent's details are typed by a person or supplied in the list file. **The runner never looks one up.**

## Emails to estate agents

For a house that is on the market: an enquiry, a request to view, or an offer. The draft is a template filled by code (no model).

Each email is:

```json
{
  "id": "uuid", "propertyId": "uuid", "kind": "enquire | viewing | offer",
  "status": "draft | waiting_for_you | approved | approved_not_sent | sending | sent | failed | not_sent",
  "to": { "name": "text or null", "email": "address" },
  "subject": "text", "body": "text", "offerAmount": 172500,
  "problems": ["what the checks found wrong"], "warnings": ["shown before a yes; they do not stop it"],
  "payloadHash": "64 hex characters, or null while it cannot be sent",
  "createdAt": "ISO", "updatedAt": "ISO", "sentAt": "ISO or null", "from": "the mailbox it went from, or null",
  "reason": "a fixed code, or null", "note": "words to show beside it, or null"
}
```

The checks, on every draft and every edit: a recipient that is an email address; a subject and a message; nothing left in `[square brackets]`; an enquiry or a viewing request holds no price. **An offer** must have a figure, the figure must stand in the message, no other money figure may, every figure is written in full, and the message must say **"subject to contract"**. Warnings: an offer above the asking price, and above the most the sheet says to pay.

### POST /v1/property/houses/:id/messages

Body `{ "kind": "enquire | viewing | offer", "to": { "name"?, "email" }?, "offerAmount": 172500? }`. Without `to`, the house's own agent details are used if a person gave them; otherwise the draft has no recipient and cannot wait for a yes. A typed `to` is kept on the house. `offerAmount` is whole pounds, only with `offer`, and only the client may give it. A new draft sets aside an open one of the same kind for the same house. Answers `{ "message": { ... }, "held": "why it is not waiting for a yes, or null" }`; 409 `not_on_the_market` or `house_passed`; 422 for a bad field.

`held`: `no_recipient`, `fails_checks` (see `problems`), `suppressed`, `house_passed`, `not_on_the_market`, or a gateway refusal (`kill_switch`, `cap_exceeded`, ...).

### POST /v1/property/messages/:id

Body, any of `{ "subject", "body", "to": { "name"?, "email" } | null, "offerAmount": number | null }`. **Any change to what would be sent voids a yes, or the wait for one**, and the email is put to wait again on what it now says, with a new `payloadHash`. A new figure is put into the words wherever the old one stood. An edit never sends. Answers `{ "message", "held" }`; 409 `already_sent`.

### POST /v1/property/messages/:id/decision

Body `{ "decision": "send" | "dont_send", "payloadHash": "the hash shown (needed with send)" }`. The client only. Answers 200 `{ "status", "reason"?, "note"? }`, or 409 `{ "reason" }`: `wrong_account`, `no_recipient`, `no_offer_figure`, `payload_mismatch`, `fails_checks`, `suppressed`, `house_passed`, `payload_changed`, `already_sent`, `already_tried`, or a gateway refusal before any yes.

- Dry run: `{ "status": "approved_not_sent", "reason": "dry_run", "note": "Dry run: ..." }`.
- Live: `{ "status": "sent" }`; or `approved` with `reason` `no_mailbox`, `kill_switch` or `cap_exceeded` (the yes stands; press Send again later); or `waiting_for_you` with `reason` `mail_unreachable` or `mailbox_login_failed` (it certainly did not go; that yes was spent on the try, so it waits for a new one); or `failed` with `reason` `send_failed:<code>` (the mail server was reached: it may have gone, and it is never tried again).

## Letters to owners

For a house that is **not** on the market. **Individuals are written to by post only.** There is no email or telephone field for an owner anywhere: not in the table, not in the action, not in these routes. A request that carries one is refused (422).

Each letter is:

```json
{
  "id": "uuid", "propertyId": "uuid", "status": "as for emails",
  "ownerName": "text or null", "ownerAddress": "lines, or null", "titleNumber": "text or null",
  "body": "text", "problems": [], "notes": ["for example, that the privacy wording is a placeholder"],
  "payloadHash": "64 hex or null", "pdfSha256": "64 hex or null",
  "createdAt": "ISO", "updatedAt": "ISO", "sentAt": "ISO or null",
  "provider": "text or null", "providerReference": "text or null", "costPence": 0,
  "reason": "a fixed code, or null", "note": "words to show beside it, or null"
}
```

The owner's name and address are **typed in by a person from the title register** (the address one line per line, 2 to 7 lines, ending in a UK postcode). No title details: no proposal (`held: "no_title_details"`). When a letter is put to wait, its PDF is made and kept, and the PDF's hash is part of what is approved: what would be posted is that file, byte for byte.

**The privacy wording is not written in the code.** Until the owner stores the agreed wording (below), every letter's PDF carries a clearly marked placeholder block in its place. In dry run such a letter may be drafted and approved (nothing is posted). **In live mode it cannot wait for a yes, be approved or go**: `held: "privacy_wording_missing"`.

- `POST /v1/property/houses/:id/letters` body `{ "ownerName"?, "ownerAddress"?, "titleNumber"? }` (name and address together or neither). 409 `on_the_market`, `house_passed`. Answers `{ "letter", "held" }`.
- `POST /v1/property/letters/:id` body any of `{ "body", "ownerName", "ownerAddress", "titleNumber" }`. A change voids a yes and makes a new PDF.
- `POST /v1/property/letters/:id/decision` as for emails. Dry run: `approved_not_sent`. Live with no post provider (as today): `{ "status": "approved", "reason": "post_not_connected" }`. If the wording has changed since the letter was shown: 409 `payload_mismatch`, and it waits again with a new PDF.
- `GET /v1/property/letters/:id/pdf` answers `application/pdf`: the file that waits or was approved, or for a draft how it would look now. **Personal data.**

`held` for a letter: `no_title_details`, `fails_checks`, `suppressed`, `house_passed`, `on_the_market`, `privacy_wording_missing`, or a gateway refusal.

### POST /v1/property/letter-wording

Owner only. Body `{ "privacy": "the agreed wording" }` (at most 1,500 characters; empty, or still in `[square brackets]`, is refused). Stored as a new version of a setting. Answers `{ "ok": true, "supplied": true }`.

## POST /v1/property/suppressions

Body `{ "kind": "email" | "domain" | "postal_address", "value": "text", "reason": "text" }`. Adds to the permanent do-not-contact list. Answers `{ "ok": true, "added": true | false }`. An email to a suppressed address or domain, and a letter to a suppressed postal address (the owner's, or the house's own), is held (`suppressed`): checked when it is put to wait, again before the yes, and again in the moment before sending. **There is no route that removes one.**

## Viewings  (added 3 Dec 2026)

A record of each viewing of a house: when, how it came about, and where it stands. **"Viewings booked" is the number the room is measured by**, so a person writes each one down. It is a record and nothing else: nothing is sent, there is no approval, no action and no cap, and it is exactly the same in dry run and live (and with the kill switch set).

**No personal data.** There is no field for a name, a telephone number, an email address or a note, in the table or in these routes: a request that carries anything but the fields below is refused (422). The owner of a house that is not on the market is a private individual, and nothing about them is kept here.

Each viewing is:

```json
{ "id": "uuid", "propertyId": "uuid", "at": "ISO, to the minute", "how": "agent | open | owner", "status": "booked | done | cancelled", "recordedAt": "ISO", "closedAt": "ISO or null" }
```

`how`: `agent` the estate agent confirmed it; `open` an open viewing (an auction's block viewing, an open day); `owner` the owner of a house that is not on the market agreed to it. Who typed it, and who marked it done or cancelled, are kept in the table (`recorded_by`, `closed_by`) and are not in the answer.

### POST /v1/property/houses/:id/viewings

The client, or the owner for them. Body `{ "at": "2026-12-05T10:30:00Z", "how": "agent | open | owner" }` and nothing else. `at` must say its own time zone (`Z` or an offset) and be a real moment (422 for `2026-02-31...`); seconds are dropped. It may be **up to 30 days in the past** (a viewing that has already happened can be written down) and **up to 12 months ahead**, by the runner's clock; outside that, 422. Answers `{ "viewing": { ... } }` with `status: "booked"`.

404 for an unknown house (another tenant's is unknown). 409 `house_passed` when the client's latest decision on the house is a pass. 409 `already_recorded` when the house already has a viewing at that minute that is not cancelled. 403 `not_permitted` for a viewer. Writes one event with a fixed line ("A viewing was recorded for a house") and no payload.

### POST /v1/property/viewings/:id

The client, or the owner for them. Body `{ "status": "done" | "cancelled" }` and nothing else. Only a `booked` viewing can be changed, once: **done and cancelled are final** (409 `already_done` or `already_cancelled`). When and how are never changed: cancel it and record another. Answers `{ "viewing": { ... } }`. Writes one event with a fixed line ("A viewing was marked as done" or "A viewing was cancelled") and no payload.

There is no route that deletes one.

## Leads  (added 3 Dec 2026)

The room is a lead machine: every house in the client's area, each one rated, best first. **A lead and a house on the short list are the same thing to the runner** (one row, known by its address): a lead has two ratings with the reason for each, signs, cautions and a suggested next step; a house on the short list has a full costed sheet as well; a house may have both. So a lead is opened with `GET /v1/property/houses/:id` and worked with the same routes as a house: `/decision`, `/viewings`, `/messages`, `/letters`. `GET /v1/property/houses` still lists only the houses with a sheet.

**A lead holds nothing about a person.** There is no field for a name, a telephone number or an email address, an unknown field is refused, and a sentence with an email address or a telephone number written into it is refused.

### POST /v1/property/leads/import

The owner's. Body `{ "version": "leads_2026-12-03", "leads": [ ... ], "complete": false }`, up to **2,000 leads a call** and 4 MB. A list of 17,000 is sent in pieces under one version, then marked complete (`npm run import-leads` does both: see below).

Each lead, strictly (anything else is 422, naming the lead by its place in the call and the field at fault, and nothing of the call is stored):

- every lead: `market` (`on` for sale, `off` not), `a` (the address as printed, ending with a comma and the postcode), `pc`, `num` (the house number, or `""`), `type`, `fa` (m², or null), `sell_rating` and `profit_rating` (whole numbers 1 to 5), `sell_basis` and `profit_basis` (one sentence each, 400 characters at most), `next` (exactly one of `Book a viewing`, `Read the photos`, `Confirm the house number with the agent`, `Watch for a price cut`, `Send a letter`, `Hold`, `None`), `rank` (1 is the best). Optional on any lead: `cautions`, `worth_now`, `done_up_value`, `done_up_from`, `most_to_pay_levels` (`[{ label, per_m2, works, max_price }]`, 1 to 5)
- for sale also: `price` (whole pounds), `price_kind` (`asking` or `auction guide`), `url` (https, or null), `lists`, `days_on_market`, and optionally `seen`, `seen_note`, `most_to_pay`, `why`
- not for sale also: `council`, `band`, `certificate_date`, `last_sale` (a date or null), `signs`, `cautions`, `points` (a number or null). It has no price and no link

A lead is known by its address (the same key as the short list). A later call updates the leads it names and adds new ones. **Nothing is ever deleted.** The same address twice in one call is refused, with one exception: two houses for sale printed with one address (a road with no house number, listed twice) are both kept when each has its own `url`, the second told apart by that link.

`"complete": true` (with or without leads in the same call) says the version is whole: every lead it does not name is from then on **no longer on the list**. Such a lead is kept and shown as such, and nothing can be written to anybody about it (`off_the_list`). 409 `no_leads_under_that_version`, `not_the_newest_version`; a call whose `complete` is refused stores nothing. Named again by a later version, a lead is back on the list.

Answers `{ "imported": { "version", "total", "added", "changed", "unchanged", "onMarket", "offMarket", "complete", "dropped" } }`. When a version is completed the client is sent the "new houses" notice once, with how many leads are new. Nothing goes without asking for a lead with no full sheet.

### GET /v1/property/leads

One page in rank order. Query, all optional: `market` (`on`, `off`), `sell` and `profit` (at least this rating), `sell_is` and `profit_is` (exactly this rating: one cell of the board), `council`, `next`, `q` (part of an address or a postcode, however it is typed), `decided` (`interested`, `pass`, `undecided`), `list` (`off`: the leads no longer on the list), `page` (from 1), `per` (50 unless given, 200 at most). An unknown name or value is 422.

```json
{
  "leads": [ { "id": "uuid", "address": "12 Example Road", "postcode": "AB1 2CD", "market": "off", "sellRating": 4, "profitRating": 3, "type": "terraced", "floorArea": 85,
               "price": null, "priceKind": null, "next": "Send a letter", "rank": 1, "onList": true, "hasSheet": false, "decision": null,
               "open": [ { "type": "letter", "kind": null, "status": "waiting_for_you" } ] } ],
  "total": 14682, "page": 1, "per": 50, "pages": 294
}
```

### GET /v1/property/leads/counts

```json
{ "counts": { "total": 14682, "offList": 0, "markets": { "on": 414, "off": 14268 },
              "cells": [ { "market": "off", "sell": 4, "profit": 4, "n": 155 } ],
              "next": [ { "next": "Send a letter", "n": 12355 } ],
              "councils": [ { "council": "Wigan", "n": 5000 } ],
              "version": { "label": "leads_2026-12-03", "complete": true, "at": "ISO" } } }
```

The counts are of the leads on the list. `cells` has a row for each market, likely-to-sell rating and profit rating that has a lead.

### What a house gains

`GET /v1/property/houses/:id` answers a lead too. The house now also carries `lead` (the lead as imported, or null), `leadVersion`, `onList`; and `sheet`, `price`, `priceKind` and `listVersion` are null for a lead with no sheet (a lead that is not for sale has no price). `GET /v1/property/houses` gains `comingUp: { total, viewings: [ { id, propertyId, at, how, address, postcode } ] }`: the next five viewings booked, of any house or lead.

For a lead with no sheet, an email to the agent is an enquiry or a viewing request only, and only when the list gives the agent's page: 409 `offer_needs_a_sheet`, `no_listing_link`. The agent's address is typed in, as for a house.

### Letters to "The Owner"

`POST /v1/property/houses/:id/letters` body `{ "toTheOwner": true }` drafts a letter addressed to **The Owner** at the house's own address (its street line and postcode, as the list gives them). No title is looked up and no name is held; the template's `{{owner_name}}` reads "Owner" ("Dear Owner,"). It takes no name, address or title number beside it (422). 409 `on_the_market`, `house_passed`, `off_the_list`, `no_house_number`. **Every rule for a letter applies unchanged**: post only, the client's yes on one exact PDF, the locked closing, the do-not-contact list, the privacy wording in live mode, the gateway's rung and daily cap, dry run. A letter gains `toTheOwner` and `batchId`. Typing a name and address from the title into it (`POST /v1/property/letters/:id`) makes it an ordinary letter and asks for the yes again.

### Letters prepared together

- `POST /v1/property/letter-batches` body `{ "n": 1 to 200, "filter": { the names GET /v1/property/leads takes, except market and list } }`, by the client or the owner. For the best-ranked leads that match, are not for sale, are on the list, have a house number, are not passed on, have had no letter and are not on the do-not-contact list, a letter to The Owner is made and put to the gateway to wait for a yes: **one letter at a time, by the same code as a single letter**. 409 `letter_not_ready` (the client's letter still has a part in square brackets, or does not fit a page: none is made), `no_leads_match`, `kill_switch`, `privacy_wording_missing` (live), `recommend_only`, `template_not_valid`, `already_preparing`. Answers `{ "batch" }`.
- `GET /v1/property/letter-batches/:id` answers `{ "batch": { "id", "asked", "prepared", "stopped", "filter", "count", "first": [ { "id", "propertyId", "status", "recipient": ["The Owner", "12 Example Road", "AB1 2CD"], "body", "payloadHash" } ], "template": { "body", "closing", "smallPrint", "privacySupplied" }, "shownHash", "standing": { "waiting", "approved", "approvedNotSent", "posted", "failed", "setAside", "held" }, "decidedAt", "mode" } }`. `count` is how many letters a yes now would cover; `first` is the first three of them in full, exactly as they would be printed; `template` is the wording they were all made from. **Reading it is what "shown" means**: the hash of what was shown (every covered letter's own hash is in it) is written down against the batch.
- `POST /v1/property/letter-batches/:id/decision` body `{ "decision": "send", "shownHash": "..." }` or `{ "decision": "dont_send" }`. The client's alone (409 `wrong_account`). A yes is refused unless `shownHash` is the hash last shown **and** still the hash of the letters at that moment: 409 `not_shown`, `not_what_was_shown`, `nothing_to_approve`. It is then given to each letter through the same route as its own button, so each letter's own approval records the yes. Answers `{ "result": { "yes", "posted", "approvedNotSent", "waiting", "waitingFor": { "cap_exceeded": 3 }, "refused", "refusedFor", "note" }, "batch" }`.
  - **Dry run**: every yes is recorded and used up; nothing is posted (`approvedNotSent`).
  - **Live**: the gateway carries each one out under the daily cap `letters_per_day`. When the day's cap is used up the rest keep their yes and wait (`waiting`, `cap_exceeded`): pressing again on a later day posts more of them, for as long as the yes lasts (a day from when the letter was prepared). After that the letter is put to wait again when the batch is next read, and needs a new yes.
  - `dont_send` sets the batch's letters aside (`batch_set_aside`); their leads may be written to another time.
- `GET /v1/property/letter-batches` answers `{ "batches": [ { "id", "createdAt", "asked", "prepared", "count", "standing", "decidedAt" } ] }`, newest first.

### GET /v1/property/pipeline  (added 3 Dec 2026)

Where each house the client has done something about now stands. **Read only**: it writes nothing, no event among them, and brings no status up to date. Read by the client, the owner and a viewer. It takes no query.

```json
{
  "stages": [ { "stage": "waiting", "count": 7, "houses": [ {
      "id": "uuid", "address": "12 Example Road", "postcode": "AB1 2CD", "market": "on | off", "priceKind": "asking | auction guide | null",
      "decision": "interested | pass | null", "needsReply": false,
      "items": [ { "type": "email | letter", "kind": "enquire | viewing | offer | null", "status": "as for emails", "batchId": "uuid of the letters it was prepared together with, or null" } ],
      "viewings": [ { "at": "ISO", "status": "booked | done" } ],
      "at": "ISO: when the last thing was done about it"
  } ] } ],
  "shown": 50
}
```

A house is here when it has a decision, an email or a letter that was not set aside (`not_sent`), a viewing that was not cancelled, or a reply the client wrote down; a lead and a house on the short list alike. It stands in exactly one stage, the first of these that fits, and the answer always has all nine, in this order:

| `stage` | The house |
|---|---|
| `waiting` | has an email or a letter that waits for the client's yes, or is due to go without asking (`waiting_for_you`, `scheduled`) |
| `interested` | was marked as interested, and nothing more |
| `draft` | has an email or a letter that is drafted and cannot wait for a yes yet, or that failed to go |
| `letter_approved` | has a letter with the client's yes: posted, or approved and not gone (dry run among them) |
| `email_approved` | has an email to the agent with the client's yes: sent, or approved and not gone |
| `replied` | has a reply the client wrote down: the owner or the agent came back about it |
| `viewing_booked` | has a viewing booked |
| `viewed` | has a viewing marked as done |
| `passed` | the client's latest decision is a pass |

The order they are tried in: `passed`, `waiting`, `viewed`, `viewing_booked`, `replied`, `email_approved`, `letter_approved`, `draft`, `interested`. `count` is of every house at that stage; `houses` names the 50 (`shown`) on which something was done most recently, newest first. `items` and `viewings` are everything of that house that was not set aside or cancelled, oldest first. **Nothing about a person is in it**: no agent's address, no owner's name, no reason for a pass, and none of the words of an email or a letter.

### npm run import-leads

`WH_API_TOKEN=... npm run import-leads -- --file leads.json --version <label> --url http://127.0.0.1:<port> --member <the owner's member id on that runner> [--no-complete] [--allow-remote]`. It sends the file 2,000 leads at a time, marks the version complete, reads the counts back and compares them with the file (exit 1 if they differ). The token is read from the environment and never printed; nothing of any lead is printed. **It refuses any address that is not this machine unless `--allow-remote` is given, and then only over https.**

## The Inbox, notes, the list's money line and sorts, the room's area  (added 3 Dec 2026, migration 0029)

Nothing here sends anything, and nothing here reads a mailbox. Every route is held to the tenant like every other.

### Replies the client writes down

The runner does not read the client's mailbox, and most owners ring. So a reply is **written down by a person**: the client, or the owner of the house for them. Each reply is:

```json
{ "id": "uuid", "propertyId": "uuid", "at": "ISO, to the minute: when it came", "how": "phone | email | post | in_person | text", "from": "owner | agent",
  "said": "what was said, up to 2,000 characters", "source": "recorded", "recordedAt": "ISO", "dealtAt": "ISO or null", "mayChange": true }
```

`source` is `recorded` for every reply today. The column also allows `inbound`, for a reply read from the client's mailbox one day: **nothing writes that, and no mailbox is read**. `mayChange` says whether whoever is asking may correct the reply or take it away: the member who wrote it down, or the client.

**Personal data, on purpose, and kept narrow.** What was said may be about the owner of a house: it is the client's own record. There is no field for a name, a telephone number or an email address, and a request that carries any other field is refused (422). The words are answered by `GET /v1/property/houses/:id` and (the first 160 characters of the newest) by `GET /v1/property/inbox`, and by nothing else: never an event, never the weekly summary, never the pipeline. Events carry a fixed line and no payload.

- `POST /v1/property/houses/:id/replies` body `{ "at", "how", "from", "said" }`, all four and nothing else. `at` says its own time zone, is not ahead of the runner's clock (ten minutes are allowed) and not more than 12 months back. The client or the owner (403 `not_permitted` for a viewer). Answers `{ "reply" }`. 404 for an unknown house. A house that was passed on, or has left the list, can still have a reply written down.
- `POST /v1/property/replies/:id` body any of `{ "at", "how", "from", "said" }`: put it right. Answers `{ "reply" }`. 409 `not_yours` (the owner asking about a reply the client wrote down), `already_removed`.
- `POST /v1/property/replies/:id/remove` body `{}`: take away a reply typed by mistake. Its words are blanked and the row is kept (who took it away, and when). It is no longer shown anywhere. Answers `{ "ok": true }`.
- `POST /v1/property/houses/:id/dealt-with` body `{}`: the replies about this house no longer ask for an answer. Answers `{ "ok": true, "replies": 2 }`; 409 `nothing_to_deal_with`.

**"Needs your reply."** A house needs a reply when it has a reply that has not been dealt with and that nothing has answered since: no email or letter drafted, no viewing recorded, and the house not passed on. "Since" is after the reply was written down, or more than a minute after it came (a reply is dated to the minute).

`GET /v1/property/houses/:id` gains `"replies": [ ... ]` (those not taken away, in the order they came), `"needsReply": true | false` and `"note"` (below).

### GET /v1/property/inbox

One conversation for each house the client has written about (an email or a letter that was not set aside) or heard back on (a reply). Read by the client, the owner and a viewer; it writes nothing and takes no query.

```json
{ "conversations": [ { "id": "the house's uuid", "address": "12 Example Road", "postcode": "AB1 2CD", "market": "on | off", "priceKind": "asking | auction guide | null",
    "needsReply": true, "at": "ISO: when the newest thing in it happened", "emails": 1, "letters": 0, "replies": 2,
    "last": { "type": "email | letter | reply", "kind": "enquire | viewing | offer | null", "status": "as for emails, or null", "how": "phone ... or null", "from": "owner | agent | null",
              "text": "a reply's first 160 characters, or an email's subject, or null for a letter" } } ],
  "total": 23, "needsReply": 1, "shown": 200 }
```

Those that need a reply come first, then the newest. `total` and `needsReply` count every conversation; `conversations` names the first 200 (`shown`). A thread itself is read from the house (`GET /v1/property/houses/:id`): its emails, letters, viewings and replies.

### The client's note on a house

- `POST /v1/property/houses/:id/note` body `{ "note": "text" }`, up to 4,000 characters, and nothing else. One note a house: saving again replaces it, and saving nothing clears it. The client or the owner. Answers `{ "note": { "text", "savedAt" } | null }`.
- `GET /v1/property/houses/:id` answers it as `"note": { "text", "savedAt" } | null`. It is in no other answer, no event and no summary.

### The leads list: the money line, the orders, and "ready for a letter"

`GET /v1/property/leads` gains, on every lead, four figures in whole pounds from the lead as it was imported (null where it gives none): `mostToPay` (at the works its photos show), `mostToPayLow` and `mostToPayHigh` (the least and the greatest of the most-to-pay figures by level of works: heavy works and light works), and `doneUpValue`. The database keeps them beside the lead itself (generated columns), so they cannot differ from it.

Two more query names:

- `sort`: `rank` (the default: best first), `room` (most room under the price: houses for sale by the most to pay less the asking price, largest first, where the most to pay is the figure at the works shown, else at a full refurbishment, else at the only level given; every other lead after them, best first) or `value` (highest done-up value first; those with none after them, best first). The rank settles every tie, so a page is always the same page. Anything else is 422.
- `ready=letter`: only the leads a letter could be prepared for now: not for sale, the house number known, not passed on, no letter already (drafted, waiting, approved or posted), and the house's own address not on the do-not-contact list. **It is the rule letters prepared together are chosen by**, so with the same filter the `total` is how many a batch would cover, and it falls as letters are written.

### The room's area

- `POST /v1/property/area` body `{ "area": "North West" }` (a few words, at most 40 characters) or `{ "area": null }`. The owner's alone (403 otherwise). Kept as a version of a setting.
- `GET /v1/property/houses` answers it as `"area": "text or null"`: the small word beside the wordmark. Unset, nothing is shown; the tenant's slug is never shown.

### The pipeline

`GET /v1/property/pipeline` has nine stages: `replied` (the owner or the agent came back about the house, and it has no viewing and nothing waiting) stands between `email_approved` and `viewing_booked` in the answer, and is tried after `viewing_booked` and before `email_approved`. A reply the client wrote down also puts a house in the pipeline. Each house gains `"needsReply": true | false`.

## The sourcing desk  (added 5 Dec 2026, migration 0030)

The owner's own Property room. It is a client's kind of service (`WH_TENANT_PROFILE=property-client`) started with `WH_PROPERTY_DESK=1`: no client is made, and the owner's own member row may approve, so the owner is the one who decides, grades and (in live mode) says yes. `WH_CLIENT_NAME` and `WH_CLIENT_EMAIL` must not be set there. Everything else about a client's service holds: its own database, a member on every call, nothing of the house beside it.

### The evidence a lead may carry

A house for sale may carry, all optional: `profit_levels` (the profit at the price at each level of works: `label, works, profit, ret, low, high, stamp_duty, legal, selling, fees`, whole pounds, `low` and `high` being the profit with the done-up value 15% out either way), `seen_level` (which level's label the photos show, or null), `street` and `street_sales` (`{ d: "2025-03", n: "12", p: 175000 }`: sales of the same type on that street, at most 8). An unknown field inside any of them is refused, as everywhere in a lead. A house that is not for sale takes none of them.

### GET /v1/property/desk

`{ houses, total, shown }`. The houses for sale on the list whose profit rating is 3 or more, and any house for sale the person has graded or marked as interested whatever its rating, best first, at most 600. Each is `{ id, address, postcode, listingUrl, lead, decision, passReason, grade, hasNote }` with the lead whole. Read by anyone who may read the room. Personal data: none (a lead holds nothing about a person; the note's words are not here).

### POST /v1/property/houses/:id/grade

Body `{ "level": "light" | "full" | "heavy" | "none" }` and nothing else. The works a person says the house needs: one a house, changed in place; `none` takes it back. Answers `{ grade: { level, at } | null }`. Whoever may approve gives it (the client; on a desk, the owner): anyone else is answered 403 `not_permitted`. It changes no figure: the screens read the lead's own levels at that grade. `GET /v1/property/houses/:id` now also answers `grade`. Events `grade_saved` and `grade_taken_back`, fixed words, no payload.

### Quick checks  (added 7 Dec 2026, migration 0031)

`GET /v1/property/desk` also lists any house for sale rated 2 for profit whose reason says `no house number`, `different size` or `no energy certificate` (a quick look could lift it), and any house with quick checks answered. Each house gains `checks: { answers, at } | null`, as does `GET /v1/property/houses/:id`.

`POST /v1/property/houses/:id/checks`. Body: any of these by name, each kept with the answers already there; `null` takes one back:

| Key | Answer |
|---|---|
| `status` | `yes`, `under_offer`, `gone` |
| `works` | `done_up` only. It and a grade take each other's place: a grade removes it, it removes the grade |
| `flags` | some of `tenant`, `cracks`, `non_standard`, `flat_roof`, or `["none"]` alone |
| `number` | the house's number or name, up to 20 characters |
| `m2` | 10 to 2000 (one decimal kept) |
| `lease` | whole years, 0 to 999 |
| `tenure` | `freehold`, `leasehold` |
| `build` | `brick`, `non_standard`, `cant_tell` |
| `structural` | `not_yet`, `minor`, `serious` |
| `premium` | whole pounds, 0 to 1,000,000 |

Anything else is 422. Answers `{ checks: { answers, at } | null }` (null once every answer is taken back). Whoever may approve gives them (on a desk, the owner); anyone else 403 `not_permitted`. Events `checks_saved` and `checks_taken_back`, fixed words, no payload. The free note is the house's own note (`POST /v1/property/houses/:id/note`).

`GET /v1/property/checks`. The read-back, asked of the runner directly with its token and a member (`npm run export-checks`); the site never forwards it. `{ houses: [{ id, a, slug, address, postcode, market, profitRating, answers, note, at }] }`: every house with quick checks, a grade or a note, `answers.works` being the grade (`light`, `full`, `heavy`) or `done_up`. Read by anyone who may read the room. It carries the owner's own note words.

## The weekly summary

Written by plain code (no model) on **Fridays at 08:00 in the tenant's time zone** (Europe/London), from the room's own rows: viewings first (see below), houses on the short list and new this week, the leads (how many, for sale and not, new this week, no longer on the list, and how many at each likely-to-sell rating and each profit rating), the client's decisions with the reasons for each pass, emails sent, approved in dry run, drafted and failed, letters likewise, and money spent on titles and post. Replies are "not known": the room never reads the client's mailbox. It names houses by address, and never carries an owner's name or address, an agent's email address, or the words of any email or letter.

**Viewings** are its first part, because they are what the room is measured by: booked this week (the seven days the summary covers), booked in the last 30 days, booked in total, done so far, and those still to come (booked, and later than the moment the summary is written), each with the house's address and the day and time in the tenant's time zone. At most ten are named; the count is of all of them. "Booked" is counted by when the viewing was written down, and **a viewing that was cancelled is not counted as booked**, in any of the three figures. It says nothing about how a viewing came about or who agreed to it.

**Letters** are counted as prepared (drafted this week), approved (given the client's yes this week, counted from the approvals themselves) and posted; ten at most are named under a heading, with "and N more".

- `GET /v1/property/summaries` answers `{ "summaries": [ { "id", "title", "at" } ] }`, newest first. Each is read with `GET /v1/outputs/:id` (Markdown).
- `POST /v1/rooms/<floor>:property/run` writes one now (202 `{ "runId" }`; 409 `kill_switch`).

The schedule is config: `{ "live": true, "daily_at": "08:00", "days": [5] }`. `days` is optional on any room's schedule: the days of the week it runs on, 1 for Monday to 7 for Sunday. With no list a room runs every day, as before. A list that is not valid means the room never runs.

## Not built

No route buys a title: `property.buy_title` exists as an action with its ceiling and cap, and its connector is an interface with a stub. No SMS. No email is sent to tell the client a summary is ready.


## Templates the client edits  (added 2 Dec 2026)

Kinds: `enquire`, `viewing`, `offer` (a subject and a message), `letter` (the message only), `contact` (one line saying how to reach the client). Placeholders are written `{{address}}`; the fixed list is `address`, `asking_price`, `offer_figure` (an offer only), `client_name`, `client_contact`, `agent_name`, `listing_link`, and `owner_name` (a letter only). Anything else in curly brackets is refused.

- `GET /v1/property/templates` answers `{ "templates": [ { "kind", "version" (0: the default, never saved), "isDefault", "subject", "body", "placeholders": [...], "locked": [ { "name", "text" } ], "problems": [...], "changedAt", "changedBy" } ] }`. `locked` is what is fixed and shown beside the editor but is not part of the template: for a letter, its closing (which names the sender) and the privacy block; for an offer, the rule it must keep.
- `GET /v1/property/templates/:kind` answers `{ "template", "history": [ { "version", "change": "saved | reset", "by", "at" } ] }`, newest first.
- `POST /v1/property/templates/:kind` body `{ "subject", "body" }` (`{ "body" }` for `letter` and `contact`). The client only (403 otherwise). 422 with what is wrong when a rule is broken. Each save is a new version; saving the same words again is not.
- `POST /v1/property/templates/:kind/reset` puts the default words back, as a new version.
- `POST /v1/property/templates/:kind/preview` body `{}` (the words in force) or `{ "subject", "body" }` (words not saved yet). Answers `{ "preview": { "subject", "body", "privacy"? } | null, "problems": [...], "note" }`, filled with a made-up house. Saves nothing.

The rules, checked on every save and again every time a draft is built: known placeholders only; an offer says "subject to contract" and states `{{offer_figure}}` in its message; no link but `{{listing_link}}`; no money figure typed in; a subject of at most 120 characters, an email of at most 3,000, a letter of at most 2,000, a contact line of at most 200 on one line. A stored template that breaks a rule is not used: drafting from it answers `409 template_not_valid`. **Saving a template never changes a draft that already exists.**

An import may carry two optional ratings per house, `sell_rating` and `profit_rating` (whole numbers 1 to 5). They are kept in `sheet` and shown as they are.

## Sign-ups  (added 2 Dec 2026, the owner's runner only)

Kept in the owner's database. On a client's runner every one of these answers 404. **They return or take personal data on purpose** (an email address, a typed name): never cached or logged. The site's server is the only caller; the browser reaches only the list and the two decisions, through the proxy, as the owner.

- `POST /v1/accounts/signup` body `{ "email", "name"? }`. Someone asked for a sign-in link. Answers `{ "status": "pending", "send": true | false }`, `{ "status": "approved", "send": true, "tenant", "member" }` or `{ "status": "revoked", "send": false }`. A new address becomes a pending account. `send` is false past a cap: 3 links a day to one address that is not approved, 20 new accounts a day in all.
- `POST /v1/accounts/verified` body `{ "email" }`. The emailed link was opened: the address is theirs.
- `POST /v1/accounts/lookup` body `{ "email" }`. Answers `{ "status": "unknown | pending | revoked" }` or `{ "status": "approved", "tenant", "member" }`. The site's proxy asks this on every request a client makes.
- `GET /v1/accounts` answers `{ "accounts": [ { "id", "email", "name", "status", "verified", "tenant", "member", "askedAt", "decidedAt" } ] }`, those waiting first.
- `POST /v1/accounts/:id/approve` body `{ "tenant": "<client's tenant slug>", "member": "<their member id there>" }`. 409 `address_not_verified` until their link has been opened. An approved account is always a client of one tenant.
- `POST /v1/accounts/:id/revoke`. Takes effect on that person's next request.

A client's runner prints its two member ids at start (`members of this tenant: owner <uuid>, client <uuid>`): the site is told the first in `HOUSE_MEMBERS`, and the second when the client's account is approved.

## Reasons, ratings and the ratings note on an import  (added 2 Dec 2026)

The list file stays a plain JSON list of houses. Each house may also carry, all optional:

- `why`: a list of up to 10 lines, each 1 to 400 characters, in the list's maker's own words: why the house is on the list. Shown on the deal sheet as "Why it's here", directly under the house's header, and the first line on the house's card in the list. Absent or empty: nothing is shown.
- `sell_rating` and `profit_rating`: whole numbers 1 to 5. Shown as "Likely to sell" and "Profit", each only when present.

They are kept in `sheet` exactly as sent. Anything else that is not in the list of known fields still refuses the whole import.

**What the ratings mean** is one line for the whole list, not part of any house, so it does not go in the list file. It travels beside it in the import's body:

```
POST /v1/property/import?version=list_v2
{ "houses": [ ...the list file's contents, unchanged... ], "ratings_note": "Likely to sell: 5 is on the market now. Profit: 5 is the top fifth of this list." }
```

- `ratings_note` is text of at most 1,200 characters with no line breaks. Leave the key out and the note stays as it was. `"ratings_note": null` takes it away.
- A bare list (the file itself as the body) is still accepted and leaves the note as it was.
- In the site, the owner's strip above the client's room has an optional box, "What the ratings mean": type or paste it there when loading the list and the site wraps the file as above.

`GET /v1/property/houses` answers it as `"ratingsNote": "text or null"`, shown once above the filters, closed, behind a plain link "What the ratings mean" that opens it in place.

## The client's settings, sending without asking, and notices  (added 2 Dec 2026)

### `GET /v1/property/settings`

Read by the client and by the owner. Answers:

```
{
  "settings": {
    "auto":   { "enquire": { "on": false, "since": null, "by": null }, "viewing": {...}, "letter": {...} },
    "rules":  { "minProfitRating": null, "areas": [] },
    "waitMinutes": 30,
    "limits": { "agentEmailsPerDay": null, "lettersPerDay": null, "moneyPencePerMonth": null },
    "notify": { "newHouses": true, "waiting": true, "waitingHours": 4, "autoSends": true, "weekly": true }
  },
  "version": 0, "changedAt": null,
  "conditions": { "enquire": [ { "key": "mailbox", "ok": false, "text": "Your mailbox is connected" }, ... ], "viewing": [...], "letter": [...] },
  "always": { "email": [...], "letter": [...] },
  "mode": "dry_run", "stopped": false, "scheduled": 0
}
```

There is no `offer` under `auto`, and there never will be: an offer always needs the client's yes.

### `POST /v1/property/settings`

The client's alone (the owner is answered 403). The body is any part of `settings` above, with `auto` given as plain true or false: `{ "auto": { "enquire": true } }`, `{ "waitMinutes": 20 }`, `{ "limits": { "agentEmailsPerDay": 5 } }`. An unknown key anywhere is refused (422), `auto.offer` among them. Limits: `waitMinutes` 5 to 1440; `minProfitRating` 1 to 5 or null; `areas` up to 60 postcode districts ("M20"); the daily limits 1 to 500 or null; `moneyPencePerMonth` in pence; `waitingHours` 1 to 72.

Turning a switch on is refused unless every one of its conditions holds:

| Answer | Meaning |
|---|---|
| 409 `cannot_turn_on:<kind>:<keys>` | These conditions do not hold (the `key`s from `conditions`). |
| 409 `turn_it_off_first:<kind>:<keys>` | The switch is on, and this change would take away something it stands on. |
| 409 `everything_is_stopped` | The kill switch is set. |

Each change is a new version in `property_settings`. Turning a switch on or off also writes the rung of the action type behind it (3 or 2), in the client's name.

### `POST /v1/property/templates/:kind/confirm`

`enquire`, `viewing` or `letter`. The client says the template in force is right as it stands: a new version with the same words, marked `confirmed`. Needed before a letter may go without asking; for the two emails, saving their own wording does as well.

### `GET /v1/property/suppressions`

The room's do-not-contact list, newest first: `{ "suppressions": [ { "kind": "email", "value": "...", "reason": "...", "at": "..." } ] }`. The value is as it is matched (lower case; a postal address without punctuation).

### What an email or a letter gains

`"auto": true` when the client's setting drafted it, and `"sendsAt"`: when it will go without asking (only while its `status` is `"scheduled"`). On a scheduled one, `decision: "dont_send"` stops it, an edit turns it into an ordinary draft that waits for a yes, and `decision: "send"` sends it now as the client's own yes.

### `POST /v1/kill-switch`

On a client's tenant the client may set it (`{ "on": true }`) and may not clear it (403). The owner may do both.

### Notices to the client

Sent by the runner to the client's sign-in address when `NOTIFY_RESEND_API_KEY` and `NOTIFY_FROM_EMAIL` are set: new houses (one per import, with the count), something has waited for a yes for `waitingHours`, what was sent without asking (once, the day after), and the Friday summary. A count and a link (`WH_HOUSE_URL`), never an address, a name or a figure. Each is recorded in `property_notices` with what happened: `sent`, `switched_off`, `no_sender` or `failed` (a failed one is not tried again).
