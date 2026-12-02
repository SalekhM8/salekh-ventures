-- 0025: self-serve sign-up to the house.
--
--   house_accounts  one row per email address that has asked to sign in and is not on the server's own list.
--                   Kept in the OWNER's database only. A new one is 'pending' and can see nothing. The owner
--                   approves it by attaching it to one client's tenant, as one member, in one role; or revokes
--                   it. The site's proxy reads this on every request a client makes, so a revoke takes effect at
--                   once and nothing needs redeploying to let a person in. The typed name is a label for the owner
--                   to read and nothing more: who someone is, is the address their link was sent to.
--   house_signups   one row per request for a link from an address that is not approved, to hold the caps (per
--                   address and in all, per day) that stop the form being used to send mail to strangers.
--                   Holds a hash of the address, not the address.
--
-- Personal data: an email address and a typed name. Read only by the owner's own house and the site's server.

create table house_accounts (
  account_id   uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants (tenant_id),
  business_id  uuid check (business_id is null),
  -- Lower case. The identity: the address a sign-in link is sent to.
  email        text not null check (length(email) between 3 and 254 and email = lower(email)),
  -- As typed on the form. A label only: never used to decide anything.
  typed_name   text check (typed_name is null or length(typed_name) between 1 and 120),
  status       text not null default 'pending' check (status in ('pending', 'approved', 'revoked')),
  -- Set when the emailed link was opened: the address is really theirs.
  verified_at  timestamptz,
  -- The mapping the site's proxy uses, set by the owner on approval: which client's tenant, as which member there.
  to_tenant    text check (to_tenant is null or to_tenant ~ '^[a-z0-9][a-z0-9-]{0,59}$'),
  to_member    uuid,
  decided_by   uuid,
  decided_at   timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  foreign key (tenant_id, decided_by) references members (tenant_id, member_id),
  unique (tenant_id, email),
  check ((status = 'approved') = (to_tenant is not null and to_member is not null)),
  check (status = 'pending' or (decided_by is not null and decided_at is not null))
);

create table house_signups (
  signup_id    uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants (tenant_id),
  business_id  uuid check (business_id is null),
  email_hash   text not null check (email_hash ~ '^[0-9a-f]{64}$'),
  -- Whether this request made a new pending account, and whether a link was allowed to go.
  created_account boolean not null,
  link_allowed boolean not null,
  created_at   timestamptz not null default now()
);
create index house_signups_day_idx on house_signups (tenant_id, created_at);

do $$
declare t text;
begin
  foreach t in array array['house_accounts', 'house_signups'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('revoke all on table %I from public', t);
    execute format('create policy tenant_isolation on %I as restrictive for all to public using (tenant_id = (select wh_tenant())) with check (tenant_id = (select wh_tenant()))', t);
    execute format('create policy role_access on %I as permissive for all to wh_agent, wh_gateway, wh_ui using (true) with check (true)', t);
    execute format('grant select on %I to wh_ui', t);
  end loop;
end $$;

-- No delete for anyone. An account is revoked, never removed; a sign-up request is never changed.
grant select, insert on house_accounts, house_signups to wh_gateway;
grant update (typed_name, status, verified_at, to_tenant, to_member, decided_by, decided_at, updated_at) on house_accounts to wh_gateway;
