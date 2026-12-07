-- 0031: quick checks. The few things a person can check on a listing or a legal pack in a minute, as tap answers.
--
-- One row a house, its answers changed in place: still available, the flags on the page, the house number, the floor
-- area on the floorplan, the years left on a lease, the tenure, how it is built, an engineer's report, extra buyer's
-- fees in the legal pack, and "already done up" (the other levels of works are the house's grade, 0030). The runner
-- checks every answer against a fixed list before it is stored. Whose answers they are and when are kept. Nothing
-- here is about a person.

create table property_checks (
  tenant_id    uuid not null references tenants (tenant_id),
  business_id  uuid not null,
  property_id  uuid not null,
  answers      jsonb not null check (jsonb_typeof(answers) = 'object' and length(answers::text) <= 4000),
  answered_by  uuid not null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  primary key (tenant_id, property_id),
  foreign key (tenant_id, business_id) references businesses (tenant_id, business_id),
  foreign key (tenant_id, property_id) references properties (tenant_id, property_id),
  foreign key (tenant_id, answered_by) references members (tenant_id, member_id)
);

alter table property_checks enable row level security;
alter table property_checks force row level security;
revoke all on table property_checks from public;
create policy tenant_isolation on property_checks as restrictive for all to public using (tenant_id = (select wh_tenant())) with check (tenant_id = (select wh_tenant()));
create policy role_access on property_checks as permissive for all to wh_agent, wh_gateway, wh_ui using (true) with check (true);
grant select on property_checks to wh_ui;
-- Answers are given, changed or all taken back (the row is removed: it says nothing about anybody).
grant select, insert, delete on property_checks to wh_gateway;
grant update (answers, answered_by, updated_at) on property_checks to wh_gateway;
