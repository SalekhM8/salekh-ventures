-- 0024: the client's own wording for the Property room's emails and letters.
--
--   property_templates  one row per SAVE of a template. Append only: the newest version of a kind is the one in
--                       force, and every earlier one stays, with who saved it and when. No row for a kind means
--                       the default wording in code is in force.
--
-- kind
--   enquire, viewing, offer  the three emails to estate agents (a subject and a message)
--   letter                   the letter to the owner of a house that is not on the market (the message only: the
--                            closing that names the sender, and the privacy block, are added by code and are
--                            not part of what is stored here, so no edit can change or remove them)
--   contact                  the one line that says how to reach the client, used where a template asks for it
--
-- What a template may contain is checked by code on every save and again every time a draft is built from it
-- (property/templates.ts): placeholders from a fixed list only, "subject to contract" in an offer, length limits,
-- no links. Saving a template never touches a draft that already exists: a draft is its own stored text.
--
-- Agent tools: nothing. The gateway's role writes a version. The UI's role reads.

create table property_templates (
  property_template_id uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants (tenant_id),
  business_id uuid not null,
  kind        text not null check (kind in ('enquire', 'viewing', 'offer', 'letter', 'contact')),
  version     integer not null check (version >= 1),
  -- Only the three emails have a subject.
  subject     text check (subject is null or length(subject) between 1 and 200),
  body        text not null check (length(body) between 1 and 4000),
  -- 'saved': the client's own wording. 'reset': put back to the default (the default's words are stored, so the
  -- history shows exactly what was in force).
  change      text not null check (change in ('saved', 'reset')),
  changed_by  uuid not null,
  created_at  timestamptz not null default now(),
  foreign key (tenant_id, business_id) references businesses (tenant_id, business_id),
  foreign key (tenant_id, changed_by) references members (tenant_id, member_id),
  unique (tenant_id, business_id, kind, version),
  check ((subject is not null) = (kind in ('enquire', 'viewing', 'offer')))
);

alter table property_templates enable row level security;
alter table property_templates force row level security;
revoke all on table property_templates from public;
create policy tenant_isolation on property_templates as restrictive for all to public
  using (tenant_id = (select wh_tenant())) with check (tenant_id = (select wh_tenant()));
create policy role_access on property_templates as permissive for all to wh_agent, wh_gateway, wh_ui using (true) with check (true);

-- Append only: no update and no delete for anyone.
grant select, insert on property_templates to wh_gateway;
grant select on property_templates to wh_ui;
