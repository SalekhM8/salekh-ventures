-- 0029: the Inbox, the client's own notes, and the leads list's money line and sorts.
--
--   property_replies   one row per reply the client heard back about a house: when, how it came (most owners ring),
--                      from whom (the owner, or the estate agent), and what was said, in the client's own words.
--                      Written down by a person today (source 'recorded'). The same row is what a reader of the
--                      client's mailbox would write one day (source 'inbound'): nothing reads a mailbox yet.
--   property_notes     one note per house: the client's own, free text, changed in place.
--   properties         four figures copied out of the lead by the database itself, so the list can show the most
--                      to pay on every row and be sorted by it without opening each lead.
--
-- PERSONAL DATA. A reply may hold what the owner of a house told the client about themselves, and a note is free
-- text. Both are the client's own record of their own dealings. There is no column for a name, a telephone number
-- or an email address, on purpose. The words are shown in the Inbox and on that house's own sheet and nowhere
-- else: never in an event, never in the weekly summary, never in a log.
--
-- A reply typed by mistake is taken away by marking it (removed_at), not by deleting the row, so that who wrote
-- what and when stays on the record. Its words are blanked when it is removed.

create table property_replies (
  property_reply_id uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants (tenant_id),
  business_id  uuid not null,
  property_id  uuid not null,
  -- When the reply was received, to the minute.
  received_at  timestamptz not null,
  how          text not null check (how in ('phone', 'email', 'post', 'in_person', 'text')),
  from_whom    text not null check (from_whom in ('owner', 'agent')),
  -- What was said, as the client wrote it down. Blank only once the reply has been removed.
  said         text not null check (length(said) <= 2000),
  -- 'recorded': typed in by a person. 'inbound': read from the client's mailbox (not built: nothing writes this yet).
  source       text not null default 'recorded' check (source in ('recorded', 'inbound')),
  -- The member who typed it in. Null only for a reply that was read from a mailbox.
  recorded_by  uuid,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  -- The client has dealt with it: it no longer asks for a reply.
  dealt_at     timestamptz,
  dealt_by     uuid,
  -- Typed by mistake and taken away again.
  removed_at   timestamptz,
  removed_by   uuid,
  foreign key (tenant_id, business_id) references businesses (tenant_id, business_id),
  foreign key (tenant_id, property_id) references properties (tenant_id, property_id),
  foreign key (tenant_id, recorded_by) references members (tenant_id, member_id),
  foreign key (tenant_id, dealt_by) references members (tenant_id, member_id),
  foreign key (tenant_id, removed_by) references members (tenant_id, member_id),
  unique (tenant_id, property_reply_id),
  check ((source = 'recorded') = (recorded_by is not null)),
  check ((dealt_at is null) = (dealt_by is null)),
  check ((removed_at is null) = (removed_by is null)),
  check (removed_at is not null or length(said) >= 1)
);

create index property_replies_property_idx on property_replies (tenant_id, property_id, received_at) where removed_at is null;
create index property_replies_business_idx on property_replies (tenant_id, business_id, received_at desc) where removed_at is null;

create table property_notes (
  tenant_id    uuid not null references tenants (tenant_id),
  business_id  uuid not null,
  property_id  uuid not null,
  note         text not null check (length(note) <= 4000),
  updated_by   uuid not null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  primary key (tenant_id, property_id),
  foreign key (tenant_id, business_id) references businesses (tenant_id, business_id),
  foreign key (tenant_id, property_id) references properties (tenant_id, property_id),
  foreign key (tenant_id, updated_by) references members (tenant_id, member_id)
);

-- The lead's own figures, kept beside it by the database. Whole pounds. Null where the lead does not give one.
--   most_to_pay        the most to pay at the works its photos show (a house whose photos were read)
--   most_to_pay_low    the least of the most-to-pay figures by level of works (heavy works), and
--   most_to_pay_high   the greatest (light works): the list gives the levels in order, so these are its two ends
--   done_up_value      what it should fetch done up
--   room               for a house that is for sale: the most to pay (at the works shown, else at a full
--                      refurbishment, else at the only level given) less the asking price. Null when there is no
--                      price or no figure
alter table properties add column most_to_pay integer generated always as (round((lead ->> 'most_to_pay')::numeric)::integer) stored;
alter table properties add column most_to_pay_low integer generated always as (
  round(least((lead #>> '{most_to_pay_levels,0,max_price}')::numeric, (lead #>> '{most_to_pay_levels,-1,max_price}')::numeric))::integer) stored;
alter table properties add column most_to_pay_high integer generated always as (
  round(greatest((lead #>> '{most_to_pay_levels,0,max_price}')::numeric, (lead #>> '{most_to_pay_levels,-1,max_price}')::numeric))::integer) stored;
alter table properties add column done_up_value integer generated always as (round((lead ->> 'done_up_value')::numeric)::integer) stored;
alter table properties add column room integer generated always as (
  case when market = 'on' and price is not null
       then round(coalesce((lead ->> 'most_to_pay')::numeric, (lead #>> '{most_to_pay_levels,1,max_price}')::numeric, (lead #>> '{most_to_pay_levels,0,max_price}')::numeric))::integer - price
  end) stored;

-- The two other orders the list can be read in, each with the rank to settle ties so that a page is always the same page.
create index properties_leads_room_idx on properties (tenant_id, business_id, room desc nulls last, lead_rank, address_key) where lead is not null;
create index properties_leads_value_idx on properties (tenant_id, business_id, done_up_value desc nulls last, lead_rank, address_key) where lead is not null;

-- Row level security and grants: the same pattern as every table before these.
do $$
declare t text;
begin
  foreach t in array array['property_replies', 'property_notes'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('revoke all on table %I from public', t);
    execute format('create policy tenant_isolation on %I as restrictive for all to public using (tenant_id = (select wh_tenant())) with check (tenant_id = (select wh_tenant()))', t);
    execute format('create policy role_access on %I as permissive for all to wh_agent, wh_gateway, wh_ui using (true) with check (true)', t);
    execute format('grant select on %I to wh_ui', t);
  end loop;
end $$;

-- No delete for anyone. A reply is corrected, dealt with or marked as removed; a note is changed in place.
grant select, insert on property_replies, property_notes to wh_gateway;
grant update (received_at, how, from_whom, said, updated_at, dealt_at, dealt_by, removed_at, removed_by) on property_replies to wh_gateway;
grant update (note, updated_by, updated_at) on property_notes to wh_gateway;
