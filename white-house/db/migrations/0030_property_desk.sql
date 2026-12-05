-- 0030: the works a person saw. One grade a house, changed in place: light, full or heavy.
--
-- A list says what its maker read from the photos. Where the photos could not be opened, or the person who went
-- to the house saw something else, they say which level of works it needs, and the figures on its sheet are then
-- read at that level. Whose grade it is and when it was given are kept. Nothing here is about a person.

create table property_grades (
  tenant_id    uuid not null references tenants (tenant_id),
  business_id  uuid not null,
  property_id  uuid not null,
  level        text not null check (level in ('light', 'full', 'heavy')),
  graded_by    uuid not null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  primary key (tenant_id, property_id),
  foreign key (tenant_id, business_id) references businesses (tenant_id, business_id),
  foreign key (tenant_id, property_id) references properties (tenant_id, property_id),
  foreign key (tenant_id, graded_by) references members (tenant_id, member_id)
);

alter table property_grades enable row level security;
alter table property_grades force row level security;
revoke all on table property_grades from public;
create policy tenant_isolation on property_grades as restrictive for all to public using (tenant_id = (select wh_tenant())) with check (tenant_id = (select wh_tenant()));
create policy role_access on property_grades as permissive for all to wh_agent, wh_gateway, wh_ui using (true) with check (true);
grant select on property_grades to wh_ui;
-- A grade is given, changed or taken back (the row is removed: it says nothing about anybody).
grant select, insert, delete on property_grades to wh_gateway;
grant update (level, graded_by, updated_at) on property_grades to wh_gateway;
