-- 0026: the client's own settings (sending without asking, their limits, which emails they are sent), and a
-- record of the emails sent to tell the client something.
--
--   property_settings  the client's own switches, versioned and append only: which kinds of message may go
--                      without a yes, the rules a house must match, the wait before sending, their own limits,
--                      and which emails they want to be sent. `changed_by` is null when the system switched
--                      something OFF because a condition stopped holding. Nothing but a person switches one on.
--   property_notices   one row per email sent to tell the client something (or due and switched off), by a key
--                      that makes each one go once. Never holds the address of a house, a name or a figure.
--
-- Emails and letters gain `auto` and `auto_send_at`, and the status 'scheduled': drafted BY the setting, after it
-- was switched on, and waiting out the time in which the client can stop it. Nothing drafted before, and nothing
-- drafted by hand, is ever 'scheduled', so switching the setting on sends nothing that was already there.

create table property_settings (
  property_setting_id uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants (tenant_id),
  business_id  uuid not null,
  version      integer not null check (version >= 1),
  value        jsonb not null,
  -- The member who made the change. Null: the system switched something off.
  changed_by   uuid,
  reason       text check (reason is null or length(reason) between 1 and 200),
  created_at   timestamptz not null default now(),
  foreign key (tenant_id, business_id) references businesses (tenant_id, business_id),
  foreign key (tenant_id, changed_by) references members (tenant_id, member_id),
  unique (tenant_id, business_id, version),
  check (changed_by is not null or reason is not null)
);

create table property_notices (
  property_notice_id uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants (tenant_id),
  business_id  uuid not null,
  kind         text not null check (kind in ('new_houses', 'waiting', 'auto_rollup', 'weekly')),
  -- What makes this notice the one it is: an import, an approval's id, a day, a summary's id. Each goes at most once.
  notice_key   text not null check (length(notice_key) between 1 and 200),
  outcome      text not null check (outcome in ('sent', 'switched_off', 'no_sender', 'failed')),
  created_at   timestamptz not null default now(),
  foreign key (tenant_id, business_id) references businesses (tenant_id, business_id),
  unique (tenant_id, business_id, kind, notice_key)
);

alter table property_messages add column auto boolean not null default false;
alter table property_messages add column auto_send_at timestamptz;
alter table property_letters add column auto boolean not null default false;
alter table property_letters add column auto_send_at timestamptz;

alter table property_messages drop constraint property_messages_status_check;
alter table property_messages add constraint property_messages_status_check
  check (status in ('draft', 'scheduled', 'waiting', 'approved', 'approved_not_sent', 'sending', 'sent', 'failed', 'not_sent'));
alter table property_letters drop constraint property_letters_status_check;
alter table property_letters add constraint property_letters_status_check
  check (status in ('draft', 'scheduled', 'waiting', 'approved', 'approved_not_sent', 'sending', 'sent', 'failed', 'not_sent'));

-- Only something the setting drafted can be scheduled, and it is scheduled exactly while it has a time to go at.
alter table property_messages add check ((status = 'scheduled') = (auto_send_at is not null));
alter table property_messages add check (auto_send_at is null or auto);
alter table property_letters add check ((status = 'scheduled') = (auto_send_at is not null));
alter table property_letters add check (auto_send_at is null or auto);
-- An offer is never automatic. Held here as well as in the action's shape and its ceiling.
alter table property_messages add check (not (auto and kind = 'offer'));
-- Nothing is scheduled without somewhere to go; a letter, without the file that will be posted.
alter table property_messages add check (status <> 'scheduled' or to_address is not null);
alter table property_letters add check (status <> 'scheduled' or (owner_name is not null and owner_address is not null and pdf is not null and pdf_sha256 is not null));

-- One open email of a kind per house, and one open letter per house, now counting a scheduled one.
drop index property_messages_one_open_idx;
create unique index property_messages_one_open_idx on property_messages (tenant_id, property_id, kind)
  where status in ('draft', 'scheduled', 'waiting', 'approved', 'sending');
drop index property_letters_one_open_idx;
create unique index property_letters_one_open_idx on property_letters (tenant_id, property_id)
  where status in ('draft', 'scheduled', 'waiting', 'approved', 'sending');
create index property_messages_due_idx on property_messages (tenant_id, auto_send_at) where status = 'scheduled';
create index property_letters_due_idx on property_letters (tenant_id, auto_send_at) where status = 'scheduled';

-- Who typed an estate agent's address in. An automatic email goes only to an address that came with the list or
-- that the client typed.
alter table properties add column agent_typed_by uuid;
alter table properties add foreign key (tenant_id, agent_typed_by) references members (tenant_id, member_id);

-- "Confirmed": the client looked at a template and said it is right as it stands (needed before anything goes without a yes).
alter table property_templates drop constraint property_templates_change_check;
alter table property_templates add constraint property_templates_change_check check (change in ('saved', 'reset', 'confirmed'));

do $$
declare t text;
begin
  foreach t in array array['property_settings', 'property_notices'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('revoke all on table %I from public', t);
    execute format('create policy tenant_isolation on %I as restrictive for all to public using (tenant_id = (select wh_tenant())) with check (tenant_id = (select wh_tenant()))', t);
    execute format('create policy role_access on %I as permissive for all to wh_agent, wh_gateway, wh_ui using (true) with check (true)', t);
    execute format('grant select on %I to wh_ui', t);
  end loop;
end $$;

-- No update and no delete for anyone: settings and notices are append only.
grant select, insert on property_settings, property_notices to wh_gateway;
grant update (auto_send_at) on property_messages, property_letters to wh_gateway;
grant update (agent_typed_by) on properties to wh_gateway;
