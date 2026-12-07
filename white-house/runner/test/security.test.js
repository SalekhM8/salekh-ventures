// The things most likely to be silently wrong: database roles and row level security.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { adminUrl, control, makeWorld, openHarness, request, rows, yes } from "./helpers.js";

const h = openHarness();
after(() => h.close());

const ALL_TABLES = [
  "tenants", "businesses", "members", "config_versions", "runs", "events", "proposals", "approvals",
  "actions", "budget_ledger", "metrics", "memory_notes", "scores", "eval_cases", "eval_runs",
  "queue_items", "notifications", "devices", "public_feed", "outputs",
  "prospects", "prospect_events", "suppressions", "fetched_pages", "prospect_competitors", "search_coverage", "enquiries",
  "call_outcomes", "followups", "owner_put_backs", "plans", "instructions", "instruction_updates",
  "properties", "property_decisions", "property_messages", "property_letters", "property_templates", "house_accounts", "house_signups", "property_settings", "property_notices",
  "property_viewings", "property_lead_imports", "property_letter_batches", "property_replies", "property_notes", "property_grades", "property_checks",
];

/** Two tenants, each with rows in every table. */
let a;
let b;
async function fill(w) {
  const waiting = await w.gateway.submit(request(w, { businessId: w.otherBusinessId }));
  // floor two is at rung 2 here, floor one at rung 4
  await w.gateway.answerApproval(yes(w, waiting));
  const done = await w.gateway.submit(request(w));
  const run = await control.startRun(
    h.gatewayDb,
    { tenantId: w.tenantId, businessId: w.businessId, department: "data", trigger: "test fixture", model: null },
    { now: w.clock.now() },
  );
  await control.finishRun(
    h.gatewayDb,
    { tenantId: w.tenantId, runId: run.runId, status: "done", tokensIn: 1, tokensOut: 1, tokensCached: 0, costGbp: 0.01 },
    { now: w.clock.now() },
  );
  const t = [w.tenantId, w.businessId];
  await h.admin.query(
    `insert into metrics (tenant_id, business_id, metric, value, metric_date, source, metric_window)
     values ($1, $2, 'fixture_metric', 1, '2026-11-16', 'test fixture', '7d')`, t);
  await h.admin.query(
    `insert into memory_notes (tenant_id, business_id, department, note, status, approved_by) values
       ($1, $2, 'data', 'fixture approved note', 'approved', $3),
       ($1, $2, 'data', 'fixture proposed note', 'proposed', null)`, [...t, w.ownerId]);
  await h.admin.query(
    `insert into scores (tenant_id, business_id, action_id, member_id, score) values ($1, $2, $3, $4, 9)`,
    [...t, done.actionId, w.ownerId]);
  await h.admin.query(
    `insert into eval_cases (tenant_id, business_id, department, title, situation, expected)
     values ($1, $2, 'data', 'fixture case', '{}', '{}')`, t);
  await h.admin.query(
    `insert into eval_runs (tenant_id, business_id, department, trigger) values ($1, $2, 'data', 'test fixture')`, t);
  await h.admin.query(
    `insert into queue_items (tenant_id, business_id, kind, from_department, title)
     values ($1, $2, 'handoff', 'data', 'fixture handoff')`, t);
  await h.admin.query(
    `insert into devices (tenant_id, member_id, platform, subscription) values ($1, $2, 'web', '{}')`,
    [w.tenantId, w.ownerId]);
  await h.admin.query(
    `insert into public_feed (tenant_id, business_id, department, state, line, visible_after)
     values ($1, $2, 'data', 'working', 'fixture line', now())`, t);
  await h.admin.query(
    `insert into outputs (tenant_id, business_id, department, title, body) values ($1, $2, 'data', 'fixture output', 'fixture body')`, t);
  const prospect = async (name) => (await h.admin.query(
    `insert into prospects (tenant_id, business_id, name, domain_key) values ($1, $2, $3, $4) returning prospect_id`, [...t, name, `${name}-${w.tenantId.slice(0, 8)}.example.test`])).rows[0].prospect_id;
  const one = await prospect("fixture-one");
  const two = await prospect("fixture-two");
  await h.admin.query(`insert into prospect_events (tenant_id, business_id, prospect_id, stage, reason) values ($1, $2, $3, 'found', 'fixture')`, [...t, one]);
  await h.admin.query(`insert into prospect_competitors (tenant_id, business_id, prospect_id, competitor_id, comparison) values ($1, $2, $3, $4, '{}')`, [...t, one, two]);
  await h.admin.query(`insert into suppressions (tenant_id, kind, value_key, reason) values ($1, 'domain', 'fixture-suppressed.example.test', 'test fixture')`, [w.tenantId]);
  await h.admin.query(`insert into fetched_pages (tenant_id, business_id, cache_key, day, kind, items) values ($1, $2, repeat('a', 64), '2026-11-16', 'read', '[]')`, t);
  await h.admin.query(`insert into enquiries (tenant_id, business_id, prospect_id, to_address, to_address_key, subject, body) values ($1, $2, $3, $4, $4, 'fixture subject', 'fixture body')`, [...t, one, `fixture-${w.tenantId.slice(0, 8)}@example.test`]);
  await h.admin.query(`insert into search_coverage (tenant_id, business_id, area, last_searched_at) values ($1, $2, 'Fixtureton', now())`, t);
  await h.admin.query(`insert into call_outcomes (tenant_id, business_id, prospect_id, outcome, note) values ($1, $2, $3, 'no_answer', 'fixture note')`, [...t, one]);
  await h.admin.query(`insert into followups (tenant_id, business_id, prospect_id, subject, body) values ($1, $2, $3, 'fixture subject', 'fixture body')`, [...t, one]);
  await h.admin.query(`insert into owner_put_backs (tenant_id, business_id, prospect_id, reason) values ($1, $2, $3, 'fixture reason')`, [...t, one]);
  await h.admin.query(`insert into plans (tenant_id, business_id, prospect_id, trigger, body) values ($1, $2, $3, 'asked', 'fixture plan')`, [...t, one]);
  const said = await h.admin.query(`insert into instructions (tenant_id, said) values ($1, 'fixture instruction') returning instruction_id`, [w.tenantId]);
  await h.admin.query(`insert into instruction_updates (tenant_id, instruction_id, status, by_kind) values ($1, $2, 'reading', 'system')`, [w.tenantId, said.rows[0].instruction_id]);
  // The Property room (0023). Made-up houses on made-up streets.
  const house = (await h.admin.query(
    `insert into properties (tenant_id, business_id, address, postcode, address_key, market, price, price_kind, sheet, list_version)
     values ($1, $2, '1 Fixture Row', 'ZZ9 9ZZ', '1 fixture row zz99zz', 'off', 100000, 'its value today', '{}', 'fixture') returning property_id`, t)).rows[0].property_id;
  await h.admin.query(`insert into property_decisions (tenant_id, business_id, property_id, decision, reason, member_id) values ($1, $2, $3, 'pass', 'fixture reason', $4)`, [...t, house, w.ownerId]);
  await h.admin.query(`insert into property_messages (tenant_id, business_id, property_id, kind, subject, body, created_by) values ($1, $2, $3, 'enquire', 'fixture subject', 'fixture body', $4)`, [...t, house, w.ownerId]);
  await h.admin.query(`insert into property_letters (tenant_id, business_id, property_id, body, created_by) values ($1, $2, $3, 'fixture letter', $4)`, [...t, house, w.ownerId]);
  await h.admin.query(`insert into house_accounts (tenant_id, email) values ($1, $2)`, [w.tenantId, `fixture-${w.tenantId.slice(0, 8)}@example.test`]);
  await h.admin.query(`insert into house_signups (tenant_id, email_hash, created_account, link_allowed) values ($1, repeat('a', 64), true, true)`, [w.tenantId]);
  await h.admin.query(`insert into property_templates (tenant_id, business_id, kind, version, body, change, changed_by) values ($1, $2, 'letter', 1, 'fixture template', 'saved', $3)`, [...t, w.ownerId]);
  await h.admin.query(`insert into property_settings (tenant_id, business_id, version, value, changed_by) values ($1, $2, 1, '{}', $3)`, [...t, w.ownerId]);
  await h.admin.query(`insert into property_notices (tenant_id, business_id, kind, notice_key, outcome) values ($1, $2, 'weekly', 'fixture', 'no_sender')`, t);
  await h.admin.query(`insert into property_viewings (tenant_id, business_id, property_id, viewing_at, how, recorded_by) values ($1, $2, $3, '2026-12-05T10:30:00Z', 'owner', $4)`, [...t, house, w.ownerId]);
  // Leads (0028): a version of the leads list, and a batch of letters prepared together.
  await h.admin.query(`insert into property_lead_imports (tenant_id, business_id, version, leads, calls) values ($1, $2, 'fixture-leads', 1, 1)`, t);
  await h.admin.query(`insert into property_letter_batches (tenant_id, business_id, filter, asked, created_by) values ($1, $2, '{}', 3, $3)`, [...t, w.ownerId]);
  // The Inbox (0029): a reply the client wrote down, and the client's own note on a house.
  await h.admin.query(`insert into property_replies (tenant_id, business_id, property_id, received_at, how, from_whom, said, recorded_by) values ($1, $2, $3, '2026-12-01T10:30:00Z', 'phone', 'owner', 'fixture reply', $4)`, [...t, house, w.ownerId]);
  await h.admin.query(`insert into property_notes (tenant_id, business_id, property_id, note, updated_by) values ($1, $2, $3, 'fixture note', $4)`, [...t, house, w.ownerId]);
  // The desk (0030): the works a person says a house needs.
  await h.admin.query(`insert into property_grades (tenant_id, business_id, property_id, level, graded_by) values ($1, $2, $3, 'full', $4)`, [...t, house, w.ownerId]);
  // Quick checks (0031): the answers a person gave on a house.
  await h.admin.query(`insert into property_checks (tenant_id, business_id, property_id, answers, answered_by) values ($1, $2, $3, '{"status":"yes"}', $4)`, [...t, house, w.ownerId]);
}

before(async () => {
  a = await makeWorld(h, { rung: 4 });
  b = await makeWorld(h, { rung: 4 });
  for (const w of [a, b]) {
    // Floor two is put at rung 2 directly (test fixture), so the fixture has an approval as well.
    await h.admin.query(
      `insert into config_versions (tenant_id, business_id, kind, key, value, version, changed_by_kind, reason)
       values ($1, $2, 'rung', 'dummy.action', '{"rung": 2}', 99, 'system', 'test fixture')`,
      [w.tenantId, w.otherBusinessId]);
    await fill(w);
  }
});

const denied = (db, tenantId, sql, params = []) =>
  assert.rejects(db.tx(tenantId, (tx) => tx.query(sql, params)), /permission denied/, sql);

test("every table carries tenant_id and business_id, and has row level security forced on", async () => {
  const tables = await rows(
    h,
    `select c.relname as name, c.relrowsecurity as rls, c.relforcerowsecurity as forced,
            exists (select from pg_attribute where attrelid = c.oid and attname = 'tenant_id' and not attisdropped) as has_tenant,
            exists (select from pg_attribute where attrelid = c.oid and attname = 'business_id' and not attisdropped) as has_business
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and c.relname <> 'schema_migrations'
      order by 1`,
  );
  assert.deepEqual(tables.map((t) => t.name), [...ALL_TABLES].sort());
  for (const t of tables) {
    assert.deepEqual([t.name, t.rls, t.forced, t.has_tenant, t.has_business], [t.name, true, true, true, true]);
  }
});

test("the fixture really did put rows for both tenants in every table", async () => {
  for (const table of ALL_TABLES) {
    for (const w of [a, b]) {
      const [r] = await rows(h, `select count(*)::int as n from ${table} where tenant_id = $1`, [w.tenantId]);
      assert.ok(r.n > 0, `${table} has no fixture rows`);
    }
  }
});

// ---- the agent tools role ----

test("the agent role cannot write config_versions, actions or approvals", async () => {
  const t = a.tenantId;
  await denied(h.agentDb, t,
    `insert into config_versions (tenant_id, business_id, kind, key, value, version, changed_by_kind, reason)
     values ($1, $2, 'rung', 'dummy.action', '{"rung": 4}', 1000, 'system', 'agent tries')`, [t, a.businessId]);
  await denied(h.agentDb, t, "update config_versions set value = '{\"rung\": 4}'");
  await denied(h.agentDb, t, "delete from config_versions");
  await denied(h.agentDb, t,
    `insert into actions (tenant_id, business_id, proposal_id, department, action_type, action_key, rung, input, input_hash, cap_key, cap_units, undoable)
     values ($1, $2, $3, 'data', 'dummy.action', 'agent-key', 4, '{}', 'x', 'c', 0, false)`, [t, a.businessId, randomUUID()]);
  await denied(h.agentDb, t, "update actions set verified = true");
  await denied(h.agentDb, t, "delete from actions");
  await denied(h.agentDb, t,
    `insert into approvals (tenant_id, business_id, proposal_id, department, action_type, action_key, reasoning, payload, payload_hash, expires_at)
     values ($1, $2, $3, 'data', 'dummy.action', 'agent-key', 'r', '{}', repeat('0', 64), now())`, [t, a.businessId, randomUUID()]);
  await denied(h.agentDb, t, "update approvals set status = 'approved'");
  await denied(h.agentDb, t, "delete from approvals");
});

test("the agent role cannot read or write anything else it has no business with", async () => {
  const t = a.tenantId;
  for (const table of ALL_TABLES.filter((name) => !["metrics", "memory_notes"].includes(name))) {
    await denied(h.agentDb, t, `select * from ${table}`);
  }
  for (const table of ALL_TABLES) {
    await denied(h.agentDb, t, `delete from ${table}`);
    await denied(h.agentDb, t, `update ${table} set tenant_id = tenant_id`);
  }
  await denied(h.agentDb, t, "insert into events (tenant_id, type, summary) values ($1, 'done', 'agent tries')", [t]);
  await denied(h.agentDb, t, "insert into metrics (tenant_id, business_id, metric, value, metric_date, source, metric_window) values ($1, $2, 'm', 1, now(), 's', 'w')", [t, a.businessId]);
  await denied(h.agentDb, t, "insert into memory_notes (tenant_id, department, note) values ($1, 'data', 'agent writes its own memory')", [t]);
});

test("the agent role can read metrics and approved knowledge, and insert a proposal", async () => {
  const t = a.tenantId;
  const got = await h.agentDb.tx(t, async (tx) => ({
    metrics: (await tx.query("select metric from metrics")).rows,
    notes: (await tx.query("select note, status from memory_notes")).rows,
  }));
  assert.deepEqual(got.metrics, [{ metric: "fixture_metric" }]);
  assert.deepEqual(got.notes, [{ note: "fixture approved note", status: "approved" }]);

  const proposalId = randomUUID();
  await h.agentDb.tx(t, (tx) =>
    tx.query(
      `insert into proposals (proposal_id, tenant_id, business_id, department, action_type, action_key, payload, reason)
       values ($1, $2, $3, 'data', 'dummy.action', $4, '{"target":"fixture-target","units":1}', 'test fixture')`,
      [proposalId, t, a.businessId, `agent-${proposalId}`],
    ),
  );
  const [row] = await rows(h, "select decision, key_claimed from proposals where proposal_id = $1", [proposalId]);
  assert.deepEqual(row, { decision: null, key_claimed: false }, "stored, undecided, nothing executed");
  // but it cannot write the gateway's decision into its own proposal
  await denied(h.agentDb, t,
    `insert into proposals (tenant_id, business_id, department, action_type, action_key, payload, reason, decision, effective_rung)
     values ($1, $2, 'data', 'dummy.action', 'agent-decides', '{}', 'r', 'execute', 4)`, [t, a.businessId]);
});

// ---- row level security ----

test("row level security hides another tenant's rows in every table, for every role", async () => {
  for (const [role, db] of [["gateway", h.gatewayDb], ["ui", h.uiDb]]) {
    for (const table of ALL_TABLES) {
      const seen = await db.tx(a.tenantId, async (tx) => ({
        theirs: (await tx.query(`select count(*)::int as n from ${table} where tenant_id = $1`, [b.tenantId])).rows[0].n,
        notOurs: (await tx.query(`select count(*)::int as n from ${table} where tenant_id <> $1`, [a.tenantId])).rows[0].n,
        ours: (await tx.query(`select count(*)::int as n from ${table}`)).rows[0].n,
      }));
      assert.equal(seen.theirs, 0, `${role} saw tenant B rows in ${table}`);
      assert.equal(seen.notOurs, 0, `${role} saw foreign rows in ${table}`);
      assert.ok(seen.ours > 0, `${role} should see its own rows in ${table}`);
    }
  }
  for (const table of ["metrics", "memory_notes"]) {
    const n = await h.agentDb.tx(a.tenantId, async (tx) =>
      (await tx.query(`select count(*)::int as n from ${table} where tenant_id <> $1`, [a.tenantId])).rows[0].n);
    assert.equal(n, 0);
  }
});

test("with no tenant set, a role sees nothing at all", async () => {
  for (const pool of [h.gatewayDb.pool, h.uiDb.pool]) {
    for (const table of ALL_TABLES) {
      const r = await pool.query(`select count(*)::int as n from ${table}`);
      assert.equal(r.rows[0].n, 0, table);
    }
  }
  const r = await h.agentDb.pool.query("select count(*)::int as n from metrics");
  assert.equal(r.rows[0].n, 0);
});

test("a role cannot write a row for another tenant, or change one", async () => {
  const insert = h.gatewayDb.tx(a.tenantId, (tx) =>
    tx.query("insert into events (tenant_id, type, summary) values ($1, 'done', 'cross tenant write')", [b.tenantId]));
  await assert.rejects(insert, /row-level security/);
  const agentInsert = h.agentDb.tx(a.tenantId, (tx) =>
    tx.query(
      `insert into proposals (tenant_id, business_id, department, action_type, action_key, payload, reason)
       values ($1, $2, 'data', 'dummy.action', 'cross-tenant', '{}', 'r')`, [b.tenantId, b.businessId]));
  await assert.rejects(agentInsert, /row-level security/);
  const updated = await h.gatewayDb.tx(a.tenantId, (tx) =>
    tx.query("update runs set error = 'touched by tenant A' where tenant_id = $1", [b.tenantId]));
  assert.equal(updated.rowCount, 0);
  const [r] = await rows(h, "select count(*)::int as n from runs where error = 'touched by tenant A'");
  assert.equal(r.n, 0);
});

test("no White House role is a superuser or can bypass row level security", async () => {
  const [{ is_super: isSuper }] = await rows(h, "select rolsuper as is_super from pg_roles where rolname = current_user");
  assert.equal(isSuper, true, "the test admin is a superuser, which is the only reason it can seed across tenants");
  const [{ n }] = (await h.gatewayDb.tx(a.tenantId, (tx) =>
    tx.query("select count(*)::int as n from pg_roles where rolname like 'wh_%' and (rolsuper or rolbypassrls)"))).rows;
  assert.equal(n, 0, "no White House role may bypass row level security");
});

// ---- the gateway role is limited too ----

test("the gateway role can only tighten config: no cap, budget or target, no raising a rung, no resume", async () => {
  const t = a.tenantId;
  const insert = (kind, key, value, businessId = a.businessId) =>
    h.gatewayDb.tx(t, (tx) =>
      tx.query(
        `insert into config_versions (tenant_id, business_id, kind, key, value, version, changed_by_kind, reason)
         values ($1, $2, $3, $4, $5, 5000, 'system', 'gateway tries')`,
        [t, businessId, kind, key, JSON.stringify(value)],
      ));
  await assert.rejects(insert("cap", "dummy_units_per_day", { limit: 1000000 }), /row-level security/);
  await assert.rejects(insert("budget", "data", { daily_limit_gbp: 1000000 }), /row-level security/);
  await assert.rejects(insert("target", "fixture_metric", { value: 1 }), /row-level security/);
  await assert.rejects(insert("schedule", "data", { every: "hour" }), /row-level security/);
  await assert.rejects(insert("kill_switch", "state", { engaged: false }, null), /row-level security/);
  // floor two is at rung 2: the gateway cannot put it to 3 or keep it at 2, only lower it
  await assert.rejects(insert("rung", "dummy.action", { rung: 3 }, a.otherBusinessId), /row-level security/);
  await assert.rejects(insert("rung", "dummy.action", { rung: 2 }, a.otherBusinessId), /row-level security/);
  // an action type with no rung row is at rung 1, and there is nothing below that
  await assert.rejects(insert("rung", "dummy.ceiling_two", { rung: 2 }), /row-level security/);
  await denied(h.gatewayDb, t, "update config_versions set value = '{\"rung\": 4}'");
  await denied(h.gatewayDb, t, "delete from config_versions");
});

test("nobody can delete from the log, and the UI role cannot write actions or mark an approval used", async () => {
  const t = a.tenantId;
  for (const db of [h.gatewayDb, h.uiDb]) {
    for (const table of ["events", "actions", "approvals", "proposals", "config_versions", "runs"]) {
      await denied(db, t, `delete from ${table}`);
    }
    await denied(db, t, "update events set summary = 'rewritten'");
    await denied(db, t, "update actions set input = '{}'");
    await denied(db, t, "update proposals set payload = '{}'");
  }
  await denied(h.uiDb, t, "update approvals set consumed_at = now()");
  await denied(h.uiDb, t, "update actions set verified = true");
  await denied(h.uiDb, t,
    `insert into actions (tenant_id, business_id, proposal_id, department, action_type, action_key, rung, input, input_hash, cap_key, cap_units, undoable)
     values ($1, $2, $3, 'data', 'dummy.action', 'ui-key', 4, '{}', 'x', 'c', 0, false)`, [t, a.businessId, randomUUID()]);
});

test("the Property room's tables: an individual can only be written to by post, nothing is deleted, and the database holds the rules on recipients and dry run", async () => {
  const t = a.tenantId;
  // No column anywhere in the letters table that could hold an email address or a telephone number.
  const columns = (await rows(h, "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'property_letters'")).map((r) => r.column_name);
  assert.ok(columns.includes("owner_address"));
  assert.deepEqual(columns.filter((c) => /mail|phone|tel|mobile|sms|whatsapp/i.test(c)), [], "property_letters has no email or telephone column");
  for (const db of [h.gatewayDb, h.uiDb]) {
    for (const table of ["properties", "property_decisions", "property_messages", "property_letters"]) await denied(db, t, `delete from ${table}`);
  }
  // A viewing is a record of when and how, and nothing about anybody: no column that could hold a name, a contact detail or a note.
  const viewing = await rows(h, "select column_name, data_type from information_schema.columns where table_schema = 'public' and table_name = 'property_viewings'");
  assert.deepEqual(viewing.filter((c) => /name|mail|phone|tel|mobile|sms|whatsapp|note|comment|owner|address/i.test(c.column_name)), [], "property_viewings has no column for a person or a note");
  assert.deepEqual(viewing.filter((c) => c.data_type === "text").map((c) => c.column_name).sort(), ["how", "status"], "its only text is two fixed choices");
  for (const db of [h.gatewayDb, h.uiDb]) await denied(db, t, "delete from property_viewings");
  await denied(h.gatewayDb, t, "update property_viewings set viewing_at = now()");
  await denied(h.uiDb, t, "update property_viewings set status = 'cancelled'");
  await denied(h.uiDb, t, "insert into property_viewings (tenant_id, business_id, property_id, viewing_at, how, recorded_by) values ($1, $2, $3, now(), 'agent', $4)", [t, a.businessId, randomUUID(), a.ownerId]);
  // A decision is never changed; the UI's role writes none of it.
  await denied(h.gatewayDb, t, "update property_decisions set reason = 'rewritten'");
  await denied(h.gatewayDb, t, "update properties set address = 'somewhere else'");
  for (const table of ["properties", "property_decisions", "property_messages", "property_letters"]) await denied(h.uiDb, t, `update ${table} set tenant_id = tenant_id`);
  await denied(h.uiDb, t, "insert into property_decisions (tenant_id, business_id, property_id, decision, member_id) values ($1, $2, $3, 'interested', $4)", [t, a.businessId, randomUUID(), a.ownerId]);
  // Held by the database itself, whatever the code does:
  const refuses = (sql, params, pattern) => assert.rejects(h.gatewayDb.tx(t, (tx) => tx.query(sql, params)), pattern, sql);
  const [house] = await rows(h, "select property_id from properties where tenant_id = $1", [t]);
  await refuses("insert into property_decisions (tenant_id, business_id, property_id, decision, member_id) values ($1, $2, $3, 'pass', $4)", [t, a.businessId, house.property_id, a.ownerId], /check constraint/);
  await refuses("update property_messages set status = 'waiting'", [], /check constraint/); // no address
  await refuses("update property_messages set to_address = 'agent@fixture-agents.example.test', status = 'sending'", [], /check constraint/); // never approved in live mode
  await refuses("update property_messages set to_address = 'agent@fixture-agents.example.test', status = 'sent', message_id = 'm', sent_at = now(), approved_mode = 'dry_run'", [], /check constraint/);
  await refuses("update property_letters set status = 'waiting'", [], /check constraint/); // no owner name and address from the title
  await refuses("update property_viewings set status = 'done'", [], /check constraint/); // done, with nobody and no time against it
  await refuses("insert into property_viewings (tenant_id, business_id, property_id, viewing_at, how, recorded_by) values ($1, $2, $3, now(), 'telephone', $4)", [t, a.businessId, house.property_id, a.ownerId], /check constraint/);
  await refuses("insert into properties (tenant_id, business_id, address, postcode, address_key, market, price, price_kind, sheet, list_version) values ($1, $2, '2 Fixture Row', 'ZZ9 9ZZ', '2 fixture row zz99zz', 'off', 1, 'estimate', '{}', 'fixture')", [t, a.businessId], /check constraint/);
  // Leads (0028). A row is a house with a sheet, a lead, or both; a house for sale has its asking price; one that is not has none or a valuation;
  // a lead is whole or absent; only a lead drops off the list; nothing is deleted; the leads tables have no column for a person.
  const lead = "'{}'::jsonb, 'fixture-leads', 1, 3, 3, 'Hold', now()";
  const leadColumns = "lead, lead_version, lead_rank, sell_rating, profit_rating, next_step, lead_added_at";
  const insertLead = (n, columns, values) => `insert into properties (tenant_id, business_id, address, postcode, address_key, market, ${columns}) values ($1, $2, '${n} Fixture Row', 'ZZ9 9ZZ', '${n} fixture row zz99zz', ${values})`;
  await h.gatewayDb.tx(t, (tx) => tx.query(insertLead(10, leadColumns, `'off', ${lead}`), [t, a.businessId]));
  await h.gatewayDb.tx(t, (tx) => tx.query(insertLead(11, `price, price_kind, ${leadColumns}`, `'on', 100000, 'asking', ${lead}`), [t, a.businessId]));
  await refuses(insertLead(12, "price", "'off', null"), [t, a.businessId], /properties_sheet_or_lead_check/);
  await refuses(insertLead(13, leadColumns, `'on', ${lead}`), [t, a.businessId], /properties_on_market_price_check/);
  await refuses(insertLead(14, `price, price_kind, ${leadColumns}`, `'off', 100000, 'asking', ${lead}`), [t, a.businessId], /properties_off_market_price_check/);
  await refuses(insertLead(15, `price, ${leadColumns}`, `'off', 100000, ${lead}`), [t, a.businessId], /properties_price_pair_check/);
  await refuses(insertLead(16, "lead, lead_version", "'off', '{}', 'fixture-leads'"), [t, a.businessId], /properties_lead_whole_check/);
  await refuses(insertLead(17, `sheet, ${leadColumns}`, `'off', '{}', ${lead}`), [t, a.businessId], /properties_sheet_version_check/);
  await refuses(insertLead(18, leadColumns, `'off', ${lead.replace("3, 3", "6, 3")}`), [t, a.businessId], /check constraint/);
  await refuses("update properties set on_list = false where lead is null", [], /properties_on_list_check/);
  await refuses("update property_letters set to_the_owner = true", [], /check constraint/); // "The Owner" and no other name
  await refuses("update property_letter_batches set decided_by = $1, decided_at = now(), decided_hash = repeat('a', 64)", [a.ownerId], /check constraint/); // a yes to a batch that was never shown
  for (const table of ["property_lead_imports", "property_letter_batches"]) {
    for (const db of [h.gatewayDb, h.uiDb]) await denied(db, t, `delete from ${table}`);
    await denied(h.uiDb, t, `update ${table} set tenant_id = tenant_id`);
    const named = (await rows(h, "select column_name from information_schema.columns where table_schema = 'public' and table_name = $1", [table])).map((r) => r.column_name);
    assert.deepEqual(named.filter((c) => /name|mail|phone|tel|mobile|sms|whatsapp|note|comment|owner|address/i.test(c)), [], `${table} has no column for a person`);
  }
  await denied(h.gatewayDb, t, "update property_lead_imports set version = 'another'");
  await denied(h.gatewayDb, t, "update property_letter_batches set filter = '{}', asked = 200");
  await denied(h.uiDb, t, "update properties set on_list = false");
  await refuses("insert into properties (tenant_id, business_id, address, postcode, address_key, market, price, price_kind, sheet, list_version, agent_name, agent_email, agent_source) values ($1, $2, '3 Fixture Row', 'ZZ9 9ZZ', '3 fixture row zz99zz', 'off', 1, 'its value today', '{}', 'fixture', 'Fixture Agents', 'agent@fixture-agents.example.test', 'typed')", [t, a.businessId], /check constraint/);
});

test("a tenant id that is not a uuid is refused before any query runs", async () => {
  await assert.rejects(h.gatewayDb.tx("not-a-uuid", (tx) => tx.query("select 1")), /tenant/);
});

test("the migration runner applies each file once and notices an edited file", async () => {
  const { migrate } = await import("../dist/migrate.js");
  assert.deepEqual(await migrate({ connectionString: adminUrl() }), []);
  const applied = await rows(h, "select name from schema_migrations order by name");
  assert.equal(applied.length, 31);
  assert.match(applied[0].name, /^0001_/);
  await h.admin.query("update schema_migrations set checksum = 'edited' where name = $1", [applied[7].name]);
  try {
    await assert.rejects(migrate({ connectionString: adminUrl() }), /changed since it was applied/);
  } finally {
    const { checksumOf } = await import("../dist/migrate.js");
    await h.admin.query("update schema_migrations set checksum = $2 where name = $1", [
      applied[7].name, await checksumOf(applied[7].name),
    ]);
  }
});
