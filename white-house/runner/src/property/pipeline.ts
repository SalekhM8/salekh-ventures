import type { Tx } from "../control/db.js";
import type { Member } from "../control/members.js";
import { API_STATUS, type Answer, type PropertyDeps, type Status } from "./common.js";
import { NEEDS_REPLY_SQL } from "./inbox.js";

/**
 * Where each house the client has done something about now stands. READ ONLY: it asks the room's own rows one
 * question and writes nothing (no event, no status is brought up to date here, nothing is sent).
 *
 * A house is here when it has a decision, an email or a letter that was not set aside, a viewing that was not
 * cancelled, or a reply the client wrote down. It stands in exactly one place, the first of these that fits:
 *
 *   passed            the client's latest decision is a pass
 *   waiting           an email or a letter waits for the client's yes, or is due to go without asking
 *   viewed            a viewing was marked as done
 *   viewing_booked    a viewing is booked
 *   replied           the owner or the agent came back about it (a reply the client wrote down)
 *   email_approved    an email to the agent has the client's yes (sent, or approved and not gone: dry run among them)
 *   letter_approved   a letter has the client's yes (posted, or approved and not gone)
 *   draft             an email or a letter is drafted and cannot wait for a yes yet, or failed to go
 *   interested        the client marked it as interested, and nothing more
 *
 * Nothing about a person is in the answer: an address, where it stands, and what kind of thing is in hand for it.
 */

export const STAGES = ["waiting", "interested", "draft", "letter_approved", "email_approved", "replied", "viewing_booked", "viewed", "passed"] as const;
export type Stage = (typeof STAGES)[number];
/** How many houses of each place are named. The count beside them is of all of them. */
export const PIPELINE_SHOWN = 50;

export interface PipelineHouse {
  id: string;
  address: string;
  postcode: string;
  market: "on" | "off";
  /** For a house that is for sale: "asking" or "auction guide". null: it is not for sale. */
  priceKind: string | null;
  decision: "interested" | "pass" | null;
  /** Every email and letter for it that was not set aside, oldest first. `batchId`: the letters it was prepared together with, if it was. */
  items: { type: "email" | "letter"; kind: string | null; status: string; batchId: string | null }[];
  /** A reply came back about it that still asks for an answer. */
  needsReply: boolean;
  /** Its viewings that were not cancelled, in the order they happen. */
  viewings: { at: string; status: "booked" | "done" }[];
  /** When the last thing was done about it. */
  at: string;
}

export interface PipelineView { stages: { stage: Stage; count: number; houses: PipelineHouse[] }[]; shown: number }

const GONE = "('approved', 'approved_not_sent', 'sending', 'sent')";
const written = (table: string) => `
  select property_id, bool_or(status in ('waiting', 'scheduled')) as waiting, bool_or(status in ${GONE}) as gone, bool_or(status in ('draft', 'failed')) as draft, max(updated_at) as at
    from ${table} where business_id = $1 and status <> 'not_sent' group by property_id`;

export async function readPipeline(tx: Tx, businessId: string, shown = PIPELINE_SHOWN): Promise<PipelineView> {
  const rows = (await tx.query(
    `with m as (${written("property_messages")}),
          l as (${written("property_letters")}),
          v as (select property_id, bool_or(status = 'done') as done, bool_or(status = 'booked') as booked, max(coalesce(closed_at, created_at)) as at
                  from property_viewings where business_id = $1 and status <> 'cancelled' group by property_id),
          d as (select distinct on (property_id) property_id, decision, created_at as at
                  from property_decisions where business_id = $1 order by property_id, created_at desc, property_decision_id desc),
          r as (select property_id, max(received_at) as at from property_replies where business_id = $1 and removed_at is null group by property_id),
          acted as (select property_id from m union select property_id from l union select property_id from v union select property_id from d union select property_id from r),
          placed as (
            select p.property_id, p.address, p.postcode, p.market, p.address_key, d.decision, ${NEEDS_REPLY_SQL} as needs,
                   case when p.market = 'on' then coalesce(p.lead ->> 'price_kind', p.price_kind) end as price_kind,
                   case when d.decision = 'pass' then 'passed'
                        when coalesce(m.waiting, false) or coalesce(l.waiting, false) then 'waiting'
                        when coalesce(v.done, false) then 'viewed'
                        when coalesce(v.booked, false) then 'viewing_booked'
                        when r.at is not null then 'replied'
                        when coalesce(m.gone, false) then 'email_approved'
                        when coalesce(l.gone, false) then 'letter_approved'
                        when coalesce(m.draft, false) or coalesce(l.draft, false) then 'draft'
                        else 'interested' end as stage,
                   greatest(m.at, l.at, v.at, d.at, r.at) as at
              from acted a
              join properties p on p.property_id = a.property_id and p.business_id = $1
              left join m on m.property_id = a.property_id
              left join l on l.property_id = a.property_id
              left join v on v.property_id = a.property_id
              left join d on d.property_id = a.property_id
              left join r on r.property_id = a.property_id),
          numbered as (select *, count(*) over (partition by stage)::int as n, row_number() over (partition by stage order by at desc, address_key) as place from placed)
     select property_id, address, postcode, market, price_kind, decision, needs, stage, at, n from numbered where place <= $2 order by stage, place`, [businessId, shown])).rows;
  const ids = rows.map((r) => r.property_id as string);
  const items = new Map<string, PipelineHouse["items"]>();
  const viewings = new Map<string, PipelineHouse["viewings"]>();
  if (ids.length > 0) {
    const both = (await tx.query(
      `select property_id, 'email' as type, kind, status, null::uuid as batch_id, created_at from property_messages where property_id = any ($1::uuid[]) and status <> 'not_sent'
       union all
       select property_id, 'letter' as type, null as kind, status, batch_id, created_at from property_letters where property_id = any ($1::uuid[]) and status <> 'not_sent'
       order by created_at`, [ids])).rows;
    for (const i of both) items.set(i.property_id, [...(items.get(i.property_id) ?? []), { type: i.type, kind: i.kind ?? null, status: API_STATUS[i.status as Status] ?? i.status, batchId: i.batch_id ?? null }]);
    const seen = (await tx.query("select property_id, viewing_at, status from property_viewings where property_id = any ($1::uuid[]) and status <> 'cancelled' order by viewing_at", [ids])).rows;
    for (const s of seen) viewings.set(s.property_id, [...(viewings.get(s.property_id) ?? []), { at: (s.viewing_at as Date).toISOString(), status: s.status }]);
  }
  return {
    shown,
    stages: STAGES.map((stage) => {
      const mine = rows.filter((r) => r.stage === stage);
      return {
        stage, count: Number(mine[0]?.n ?? 0),
        houses: mine.map((r): PipelineHouse => ({
          id: r.property_id, address: r.address, postcode: r.postcode, market: r.market, priceKind: r.price_kind ?? null, decision: r.decision ?? null, needsReply: r.needs === true,
          items: items.get(r.property_id) ?? [], viewings: viewings.get(r.property_id) ?? [], at: (r.at as Date).toISOString(),
        })),
      };
    }),
  };
}

type Entered = { ok: true; floor: { businessId: string; slug: string }; actor: Member } | { ok: false; answer: { status: 404 } | { status: 403; reason: string } };

export function createPipeline(deps: PropertyDeps, room: { enter: () => Promise<Entered> }) {
  /** Read by the client, the owner and a viewer alike. */
  async function view(): Promise<Answer<PipelineView>> {
    const e = await room.enter();
    if (!e.ok) return e.answer;
    return { status: 200, ...(await deps.db.tx(deps.tenantId, (t) => readPipeline(t, e.floor.businessId))) };
  }
  return { view };
}
