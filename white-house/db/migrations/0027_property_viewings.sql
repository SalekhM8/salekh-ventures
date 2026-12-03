-- 0027: a record of viewings. "Viewings booked" is the number the Property room is measured by.
--
--   property_viewings  one row per viewing of a house on the client's list: which house, when, how it came about,
--                      and where it stands. Typed in by a person. Never deleted.
--
-- A record only. Nothing is sent because of a row here, so nothing here waits for a yes, and it is the same in dry
-- run and live.
--
-- how
--   agent   the estate agent confirmed it
--   open    an open viewing anyone may come to (an auction's block viewing, an open day)
--   owner   the owner of a house that is not on the market agreed to it
--
-- status
--   booked     it is in the diary
--   done       it took place. Final
--   cancelled  it did not, and will not. Final
--
-- Personal data: none. The owner of a house that is not on the market is a private individual, and nothing about
-- them is kept here. There is no column for a name, a telephone number, an email address or a note, on purpose:
-- there is nowhere to put one.

create table property_viewings (
  property_viewing_id uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants (tenant_id),
  business_id  uuid not null,
  property_id  uuid not null,
  viewing_at   timestamptz not null,
  how          text not null check (how in ('agent', 'open', 'owner')),
  status       text not null default 'booked' check (status in ('booked', 'done', 'cancelled')),
  -- The member who typed it in, and when.
  recorded_by  uuid not null,
  created_at   timestamptz not null default now(),
  -- The member who marked it done or cancelled, and when. Null while it is booked.
  closed_by    uuid,
  closed_at    timestamptz,
  foreign key (tenant_id, business_id) references businesses (tenant_id, business_id),
  foreign key (tenant_id, property_id) references properties (tenant_id, property_id),
  foreign key (tenant_id, recorded_by) references members (tenant_id, member_id),
  foreign key (tenant_id, closed_by) references members (tenant_id, member_id),
  unique (tenant_id, property_viewing_id),
  check ((status = 'booked') = (closed_at is null)),
  check ((closed_at is null) = (closed_by is null))
);

-- One viewing of a house at one time: the same one typed twice is not two viewings. A cancelled one does not count.
create unique index property_viewings_one_idx on property_viewings (tenant_id, property_id, viewing_at) where status <> 'cancelled';
create index property_viewings_business_idx on property_viewings (tenant_id, business_id, viewing_at);

-- Row level security and grants: the same pattern as every table before this one.
do $$
declare t text;
begin
  foreach t in array array['property_viewings'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('revoke all on table %I from public', t);
    execute format('create policy tenant_isolation on %I as restrictive for all to public using (tenant_id = (select wh_tenant())) with check (tenant_id = (select wh_tenant()))', t);
    execute format('create policy role_access on %I as permissive for all to wh_agent, wh_gateway, wh_ui using (true) with check (true)', t);
    execute format('grant select on %I to wh_ui', t);
  end loop;
end $$;

-- No delete for anyone. Which house, when and how are never changed: only where it stands.
grant select, insert on property_viewings to wh_gateway;
grant update (status, closed_by, closed_at) on property_viewings to wh_gateway;
