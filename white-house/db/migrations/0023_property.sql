-- 0023: the Property room, for a client who buys houses.
--
--   properties          one row per house on the client's list, imported from the list file. Never deleted.
--   property_decisions  the client's "interested" or "pass" on a house, with the reason. Append only.
--   property_messages   one row per email to an ESTATE AGENT about a house that is on the market: an enquiry,
--                       a request to view, or an offer. Sent, if at all, from the client's own mailbox, through
--                       the gateway as `property.send_agent_email`.
--   property_letters    one row per letter to the OWNER of a house that is not on the market. Posted, if at
--                       all, through the gateway as `property.post_letter`.
--
-- Personal data. An estate agent's name and address are business contact details. The owner of a house is a
-- private individual: their name and address come from the title register, typed in by a person. They live in
-- `property_letters` and in the approval and audit rows the gateway keeps, and nowhere else: never in an event's
-- summary or payload, never in /v1/house.
--
-- INDIVIDUALS ARE WRITTEN TO BY POST ONLY. `property_letters` has no column for an email address or a telephone
-- number, on purpose: there is nowhere to put one, so nothing can be sent to one.
--
-- A recipient is given by a person (typed, or supplied in the list file), never guessed and never looked up:
-- a message without an address, or a letter without a name and address, cannot wait for a yes, be approved or go.
--
-- status (messages and letters alike)
--   draft              written; not waiting for anyone (no recipient yet, a check failed, or it was edited)
--   waiting            put to the gateway at rung 2: waiting for the client's yes
--   approved           the yes is recorded; not sent yet (live mode: nothing to send it with, or the gateway held it)
--   approved_not_sent  the yes was recorded in DRY RUN. Nothing was sent and nothing ever will be on that yes:
--                      the approval is used up. To send it for real it must be approved again.
--   sending            claimed by the connector: from here on it is never sent again, whatever happens
--   sent               accepted by the mail server (with its Message-ID) or by the post provider (with its reference)
--   failed             the send failed after the outside system was reached. Not retried: it may have gone
--   not_sent           the client said do not send it, the house was passed on, or it can no longer be sent
--
-- Agent tools: nothing. The gateway's role imports, drafts, edits, sends and records. The UI's role reads.

create table properties (
  property_id  uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants (tenant_id),
  business_id  uuid not null,
  address      text not null check (length(address) between 3 and 200),
  postcode     text not null check (length(postcode) between 5 and 8),
  -- Normalised by code: lower case, no punctuation, one space between words, then the postcode with no space.
  address_key  text not null check (length(address_key) between 5 and 220),
  -- 'on': for sale through an estate agent. 'off': not on the market.
  market       text not null check (market in ('on', 'off')),
  -- Whole pounds. An asking price for a house on the market; the list's own valuation for one that is not.
  price        integer not null check (price > 0),
  price_kind   text not null check (price_kind in ('asking', 'its value today')),
  -- The house's whole row from the list file, as imported: the deal sheet is drawn from this and nothing else.
  sheet        jsonb not null,
  listing_url  text check (listing_url is null or length(listing_url) between 10 and 500),
  -- The estate agent, for a house on the market. Typed by a person or supplied in the list file. Never looked up.
  agent_name   text check (agent_name is null or length(agent_name) between 1 and 120),
  agent_email  text check (agent_email is null or length(agent_email) between 3 and 254),
  agent_source text check (agent_source is null or agent_source in ('import', 'typed')),
  list_version text not null check (length(list_version) between 1 and 60),
  -- Where the house stood in the list it was last imported from, so it can be shown in the list's own order.
  list_position integer not null default 0 check (list_position >= 0),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  foreign key (tenant_id, business_id) references businesses (tenant_id, business_id),
  unique (tenant_id, property_id),
  unique (tenant_id, business_id, address_key),
  check ((market = 'on') = (price_kind = 'asking')),
  -- A house that is not on the market has no listing and no agent.
  check (market = 'on' or (listing_url is null and agent_name is null and agent_email is null)),
  check ((agent_source is null) = (agent_name is null and agent_email is null))
);

create index properties_business_idx on properties (tenant_id, business_id, created_at);

create table property_decisions (
  property_decision_id uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants (tenant_id),
  business_id  uuid not null,
  property_id  uuid not null,
  decision     text not null check (decision in ('interested', 'pass')),
  -- Why. Needed for a pass: it goes back to whoever makes the list.
  reason       text check (reason is null or length(reason) between 1 and 1000),
  member_id    uuid not null,
  created_at   timestamptz not null default now(),
  foreign key (tenant_id, business_id) references businesses (tenant_id, business_id),
  foreign key (tenant_id, property_id) references properties (tenant_id, property_id),
  foreign key (tenant_id, member_id) references members (tenant_id, member_id),
  check (decision <> 'pass' or reason is not null)
);

create index property_decisions_property_idx on property_decisions (tenant_id, property_id, created_at desc);

create table property_messages (
  property_message_id uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (tenant_id),
  business_id     uuid not null,
  property_id     uuid not null,
  kind            text not null check (kind in ('enquire', 'viewing', 'offer')),
  -- Whole pounds, typed by the client. Only an offer has one, and an offer cannot wait for a yes without one.
  offer_amount    integer check (offer_amount is null or offer_amount > 0),
  offer_set_by    uuid,
  to_name         text check (to_name is null or length(to_name) between 1 and 120),
  to_address      text check (to_address is null or length(to_address) between 3 and 254),
  subject         text not null check (length(subject) between 1 and 200),
  body            text not null check (length(body) between 1 and 4000),
  -- What the code checks found wrong, in plain words. Empty: it passes. A draft with problems is never proposed.
  problems        jsonb not null default '[]'::jsonb,
  -- Things the client should see before saying yes, that do not stop it (an offer above the sheet's top price).
  warnings        jsonb not null default '[]'::jsonb,
  status          text not null default 'draft'
                    check (status in ('draft', 'waiting', 'approved', 'approved_not_sent', 'sending', 'sent', 'failed', 'not_sent')),
  not_sent_reason text,
  approval_id     uuid,
  -- The mode the runner was in when the yes was recorded. Only a yes given in live mode can ever send.
  approved_mode   text check (approved_mode is null or approved_mode in ('dry_run', 'live')),
  from_address    text,
  message_id      text,
  failure         text,
  created_by      uuid not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  decided_at      timestamptz,
  sent_at         timestamptz,
  foreign key (tenant_id, business_id) references businesses (tenant_id, business_id),
  foreign key (tenant_id, property_id) references properties (tenant_id, property_id),
  foreign key (tenant_id, approval_id) references approvals (tenant_id, approval_id),
  foreign key (tenant_id, created_by) references members (tenant_id, member_id),
  foreign key (tenant_id, offer_set_by) references members (tenant_id, member_id),
  unique (tenant_id, property_message_id),
  check (kind = 'offer' or offer_amount is null),
  check ((offer_amount is null) = (offer_set_by is null)),
  check ((status = 'sent') = (message_id is not null and sent_at is not null)),
  -- Nothing can wait for a yes, be approved or go without an address; an offer, without its figure.
  check (status not in ('waiting', 'approved', 'approved_not_sent', 'sending', 'sent') or to_address is not null),
  check (status not in ('waiting', 'approved', 'approved_not_sent', 'sending', 'sent') or kind <> 'offer' or offer_amount is not null),
  -- Nothing leaves on a yes that was given in dry run.
  check (status not in ('sending', 'sent') or coalesce(approved_mode, '') = 'live'),
  check (status <> 'approved_not_sent' or coalesce(approved_mode, '') = 'dry_run')
);

-- At most one open email of each kind per house.
create unique index property_messages_one_open_idx on property_messages (tenant_id, property_id, kind)
  where status in ('draft', 'waiting', 'approved', 'sending');
create index property_messages_property_idx on property_messages (tenant_id, property_id, created_at);

create table property_letters (
  property_letter_id uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (tenant_id),
  business_id     uuid not null,
  property_id     uuid not null,
  -- From the title register, typed in by a person. Post only: there is no email or telephone column, on purpose.
  owner_name      text check (owner_name is null or length(owner_name) between 1 and 120),
  -- The address to post to, one line per line, as the title gives it.
  owner_address   text check (owner_address is null or length(owner_address) between 5 and 600),
  title_number    text check (title_number is null or length(title_number) between 1 and 30),
  title_entered_by uuid,
  body            text not null check (length(body) between 1 and 4000),
  problems        jsonb not null default '[]'::jsonb,
  status          text not null default 'draft'
                    check (status in ('draft', 'waiting', 'approved', 'approved_not_sent', 'sending', 'sent', 'failed', 'not_sent')),
  not_sent_reason text,
  approval_id     uuid,
  approved_mode   text check (approved_mode is null or approved_mode in ('dry_run', 'live')),
  -- The letter as a PDF, made when it is put to wait for a yes: what is approved is this file, byte for byte.
  pdf             bytea,
  pdf_sha256      text check (pdf_sha256 is null or pdf_sha256 ~ '^[0-9a-f]{64}$'),
  -- The post provider, its own reference for the letter, and what it charged, in pence.
  provider        text,
  provider_reference text,
  cost_pence      integer check (cost_pence is null or cost_pence >= 0),
  failure         text,
  created_by      uuid not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  decided_at      timestamptz,
  sent_at         timestamptz,
  foreign key (tenant_id, business_id) references businesses (tenant_id, business_id),
  foreign key (tenant_id, property_id) references properties (tenant_id, property_id),
  foreign key (tenant_id, approval_id) references approvals (tenant_id, approval_id),
  foreign key (tenant_id, created_by) references members (tenant_id, member_id),
  foreign key (tenant_id, title_entered_by) references members (tenant_id, member_id),
  unique (tenant_id, property_letter_id),
  check ((owner_name is null and owner_address is null) = (title_entered_by is null)),
  check ((status = 'sent') = (provider_reference is not null and sent_at is not null)),
  -- Nothing can wait for a yes, be approved or go without the owner's name and address, and the PDF that was shown.
  check (status not in ('waiting', 'approved', 'approved_not_sent', 'sending', 'sent')
         or (owner_name is not null and owner_address is not null and pdf is not null and pdf_sha256 is not null)),
  check (status not in ('sending', 'sent') or coalesce(approved_mode, '') = 'live'),
  check (status <> 'approved_not_sent' or coalesce(approved_mode, '') = 'dry_run')
);

-- At most one open letter per house.
create unique index property_letters_one_open_idx on property_letters (tenant_id, property_id)
  where status in ('draft', 'waiting', 'approved', 'sending');
create index property_letters_property_idx on property_letters (tenant_id, property_id, created_at);

-- A postal address can be put on the permanent do-not-contact list, like an email address or a domain.
alter table suppressions drop constraint suppressions_kind_check;
alter table suppressions add constraint suppressions_kind_check
  check (kind in ('domain', 'company_number', 'email', 'phone', 'name_postcode', 'postal_address'));

-- Row level security and grants: the same pattern as every table before these.
do $$
declare t text;
begin
  foreach t in array array['properties', 'property_decisions', 'property_messages', 'property_letters'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('revoke all on table %I from public', t);
    execute format('create policy tenant_isolation on %I as restrictive for all to public using (tenant_id = (select wh_tenant())) with check (tenant_id = (select wh_tenant()))', t);
    execute format('create policy role_access on %I as permissive for all to wh_agent, wh_gateway, wh_ui using (true) with check (true)', t);
    execute format('grant select on %I to wh_ui', t);
  end loop;
end $$;

-- No delete for anyone. A decision is never changed.
grant select, insert on properties, property_decisions, property_messages, property_letters to wh_gateway;
grant update (price, price_kind, market, sheet, listing_url, agent_name, agent_email, agent_source, list_version, list_position, updated_at)
  on properties to wh_gateway;
grant update (offer_amount, offer_set_by, to_name, to_address, subject, body, problems, warnings, status, not_sent_reason,
              approval_id, approved_mode, from_address, message_id, failure, updated_at, decided_at, sent_at)
  on property_messages to wh_gateway;
grant update (owner_name, owner_address, title_number, title_entered_by, body, problems, status, not_sent_reason, approval_id,
              approved_mode, pdf, pdf_sha256, provider, provider_reference, cost_pence, failure, updated_at, decided_at, sent_at)
  on property_letters to wh_gateway;

-- Retention is not decided: how long title details, letters and declined houses are kept is the owner's and the
-- client's call (see DECISIONS.md). Nothing here is purged yet.
