-- 0028: leads. The Property room holds thousands of houses for one client's area, every one rated, and not only
-- a short list with a full costed sheet each.
--
-- A LEAD AND A HOUSE ARE THE SAME ROW in `properties`, known by the same address key. A row has a full costed sheet
-- (`sheet`, from the short-list import), or a lead (`lead`, from the leads import), or both. So everything a client
-- can do to a house (interested or pass, a viewing, an email to the agent, a letter to the owner) is done to a lead
-- by the same code, the same tables and the same rules, with nothing copied.
--
--   properties.lead         the lead as it was imported, checked field by field (an unknown field is refused). It
--                           holds no person's name, telephone number or email address, and there is no field for one
--   properties.lead_version the version of the leads list that last named this lead
--   properties.lead_rank    its place in that list: 1 is the best
--   properties.sell_rating, profit_rating, next_step, council
--                           copied out of the lead so that 20,000 of them can be filtered and paged quickly
--   properties.on_list      false: the newest complete list no longer names this lead. It is kept and shown as
--                           such, and nothing is written to anybody about it
--
--   property_lead_imports   one row per version of the leads list: how many leads it has named so far, and when it
--                           was marked complete. Only a complete list can take a lead off the list
--
-- A lead that is not on the market has no price: nobody is asking one. So `price`, `price_kind`, `sheet` and
-- `list_version` may now be empty, each held to its rule by the checks below.
--
-- Letters gain two things. `to_the_owner`: the letter is addressed to "The Owner" at the house's own address, so no
-- title was looked up and no name is held. `batch_id`: the letter was prepared with others, to be shown together.
--
--   property_letter_batches one row per batch of letters prepared together from the leads. What was shown to the
--                           client (the count, the first three letters, the template) is hashed, and the client's
--                           one yes names that hash. The yes itself is still recorded on every letter's own
--                           approval, by the same code as a letter approved alone.

alter table properties alter column price drop not null;
alter table properties alter column price_kind drop not null;
alter table properties alter column sheet drop not null;
alter table properties alter column list_version drop not null;

alter table properties add column lead jsonb;
alter table properties add column lead_version text check (lead_version is null or length(lead_version) between 1 and 60);
alter table properties add column lead_rank integer check (lead_rank is null or lead_rank >= 1);
alter table properties add column sell_rating smallint check (sell_rating is null or sell_rating between 1 and 5);
alter table properties add column profit_rating smallint check (profit_rating is null or profit_rating between 1 and 5);
alter table properties add column next_step text check (next_step is null or length(next_step) between 1 and 60);
alter table properties add column council text check (council is null or length(council) between 1 and 80);
alter table properties add column on_list boolean not null default true;
-- When the row first became a lead.
alter table properties add column lead_added_at timestamptz;

-- The old rule, (market = 'on') = (price_kind = 'asking'), let nothing be empty. The same rule, now that a lead
-- which is not on the market has no price at all:
alter table properties drop constraint properties_check;
alter table properties add constraint properties_price_pair_check check ((price is null) = (price_kind is null));
alter table properties add constraint properties_on_market_price_check check (market <> 'on' or coalesce(price_kind, '') = 'asking');
alter table properties add constraint properties_off_market_price_check check (market <> 'off' or price_kind is null or price_kind = 'its value today');
-- A row is a house with a sheet, a lead, or both. Never neither.
alter table properties add constraint properties_sheet_or_lead_check check (sheet is not null or lead is not null);
alter table properties add constraint properties_sheet_version_check check ((sheet is null) = (list_version is null));
alter table properties add constraint properties_lead_whole_check
  check ((lead is null and lead_version is null and lead_rank is null and lead_added_at is null)
      or (lead is not null and lead_version is not null and lead_rank is not null and sell_rating is not null
          and profit_rating is not null and next_step is not null and lead_added_at is not null));
-- Only a lead can drop off the leads list.
alter table properties add constraint properties_on_list_check check (on_list or lead is not null);

-- Paging in rank order, and each filter, without reading every lead.
create index properties_leads_rank_idx on properties (tenant_id, business_id, lead_rank, address_key) where lead is not null;
create index properties_leads_cell_idx on properties (tenant_id, business_id, market, sell_rating, profit_rating, lead_rank) where lead is not null;
create index properties_leads_next_idx on properties (tenant_id, business_id, next_step, lead_rank) where lead is not null;
create index properties_leads_council_idx on properties (tenant_id, business_id, council, lead_rank) where lead is not null;
-- The short list (the houses with a sheet) is read whole; it must not read the leads to find them.
create index properties_sheets_idx on properties (tenant_id, business_id, list_position) where sheet is not null;

create table property_lead_imports (
  property_lead_import_id uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants (tenant_id),
  business_id  uuid not null,
  version      text not null check (length(version) between 1 and 60),
  -- The order the versions were first sent in: the newest is the highest.
  seq          bigint generated always as identity unique,
  -- How many leads the calls under this version have named so far, and in how many calls.
  leads        integer not null default 0 check (leads >= 0),
  calls        integer not null default 0 check (calls >= 0),
  started_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  -- Set when the list was said to be whole. From then on, a lead it does not name is no longer on the list.
  completed_at timestamptz,
  completed_by uuid,
  -- How many leads dropped off the list when it was completed.
  dropped      integer check (dropped is null or dropped >= 0),
  foreign key (tenant_id, business_id) references businesses (tenant_id, business_id),
  foreign key (tenant_id, completed_by) references members (tenant_id, member_id),
  unique (tenant_id, business_id, version),
  check ((completed_at is null) = (completed_by is null))
);

create table property_letter_batches (
  property_letter_batch_id uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants (tenant_id),
  business_id  uuid not null,
  -- The filter the leads were chosen by, and how many were asked for.
  filter       jsonb not null,
  asked        integer not null check (asked between 1 and 200),
  -- How many letters were prepared (fewer than asked when fewer leads matched).
  prepared     integer not null default 0 check (prepared between 0 and 200),
  -- Why preparing stopped early, when it did. A fixed code.
  stopped      text check (stopped is null or length(stopped) between 1 and 60),
  -- The hash of what was last shown to the client: the count, every letter's own hash, the first three in full.
  shown_hash   text check (shown_hash is null or shown_hash ~ '^[0-9a-f]{64}$'),
  shown_at     timestamptz,
  created_by   uuid not null,
  created_at   timestamptz not null default now(),
  -- The client's one yes: who, when, and the hash they were shown. Each letter's own approval holds the yes itself.
  decided_by   uuid,
  decided_at   timestamptz,
  decided_hash text check (decided_hash is null or decided_hash ~ '^[0-9a-f]{64}$'),
  foreign key (tenant_id, business_id) references businesses (tenant_id, business_id),
  foreign key (tenant_id, created_by) references members (tenant_id, member_id),
  foreign key (tenant_id, decided_by) references members (tenant_id, member_id),
  unique (tenant_id, property_letter_batch_id),
  check ((shown_hash is null) = (shown_at is null)),
  check ((decided_at is null) = (decided_by is null)),
  check ((decided_at is null) = (decided_hash is null)),
  -- No yes to a batch that was never shown.
  check (decided_at is null or shown_at is not null)
);

create index property_letter_batches_business_idx on property_letter_batches (tenant_id, business_id, created_at desc);

alter table property_letters add column to_the_owner boolean not null default false;
alter table property_letters add column batch_id uuid;
alter table property_letters add foreign key (tenant_id, batch_id) references property_letter_batches (tenant_id, property_letter_batch_id);
-- Addressed to "The Owner": that exact text stands where a name would, and nothing else.
alter table property_letters add check (not to_the_owner or coalesce(owner_name, '') = 'The Owner');
create index property_letters_batch_idx on property_letters (tenant_id, batch_id) where batch_id is not null;
-- Counting letters by where they stand, for the summary, without reading every one.
create index property_letters_status_idx on property_letters (tenant_id, business_id, status);

-- Row level security and grants: the same pattern as every table before these.
do $$
declare t text;
begin
  foreach t in array array['property_lead_imports', 'property_letter_batches'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('revoke all on table %I from public', t);
    execute format('create policy tenant_isolation on %I as restrictive for all to public using (tenant_id = (select wh_tenant())) with check (tenant_id = (select wh_tenant()))', t);
    execute format('create policy role_access on %I as permissive for all to wh_agent, wh_gateway, wh_ui using (true) with check (true)', t);
    execute format('grant select on %I to wh_ui', t);
  end loop;
end $$;

-- No delete for anyone. A lead is never removed: it drops off the list and is kept.
grant select, insert on property_lead_imports, property_letter_batches to wh_gateway;
grant update (leads, calls, updated_at, completed_at, completed_by, dropped) on property_lead_imports to wh_gateway;
grant update (prepared, stopped, shown_hash, shown_at, decided_by, decided_at, decided_hash) on property_letter_batches to wh_gateway;
grant update (lead, lead_version, lead_rank, sell_rating, profit_rating, next_step, council, on_list, lead_added_at) on properties to wh_gateway;
grant update (to_the_owner, batch_id) on property_letters to wh_gateway;
