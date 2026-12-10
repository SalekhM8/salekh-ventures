import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Bar, Head, type Tab } from "@/components/property/common";
import { ROOM } from "@/components/property/tabs";
import { OwnerTools } from "@/components/property/OwnerTools";
import { PropertyRoom } from "@/components/property/PropertyRoom";
import { mayUseLiveHouse, SESSION_COOKIE } from "@/lib/houseAuth";
import { deskTenant, identitiesFor, ownerTenant } from "@/lib/houseMembers";
import "./property.css";

/* A client's Property room, opened on one of its tabs. The session decides everything: nobody without one gets past
   sign-in, someone who signed up and is not approved goes to the holding page, a client sees their own room, and the
   owner sees the room of whichever client's tenant their session is on (with the two things only the owner does:
   loading a list, and moving between tenants). */
export async function openRoom({ tab: asked = null, part = "settings", house = null, batch = null, shortList = false }: { tab?: Tab | null; part?: "settings" | "wording"; house?: string | null; batch?: string | null; shortList?: boolean }) {
  const identity = mayUseLiveHouse((await cookies()).get(SESSION_COOKIE)?.value);
  if (!identity) redirect("/house/sign-in");
  if (identity.role === "pending") redirect("/house/pending");
  // The owner's own desk opens on the Desk; every other room opens on its leads. Only the desk has a Desk tab, and an Unsold tab.
  const desk = identity.role === "owner" && identity.tenant === deskTenant(process.env);
  const tab: Tab = asked === null || ((asked === "desk" || asked === "unsold") && !desk) ? (desk && !house && !batch ? "desk" : "leads") : asked;
  // The small word beside the wordmark is the client's area, when the owner has set one: the room reads it with its houses. Never the tenant's slug.
  if (identity.role === "client") return <PropertyRoom role="client" initialTab={tab} initialPart={part} initialHouse={house} initialBatch={batch} shortList={shortList} />;
  // The owner. Their own tenant has no Property room: they choose a client's.
  const home = ownerTenant(process.env);
  const tenants = identitiesFor(identity.email, process.env).map((i) => i.tenant).filter((t) => t !== home);
  const tools = <OwnerTools here={identity.tenant} home={home} tenants={tenants} />;
  if (identity.tenant === home) {
    if (tab !== "leads" || part !== "settings") redirect("/house/property");
    return <div className={ROOM}><div className="wrap"><Bar tag="Owner" /><Head title="Property rooms">Each client has a room of their own.</Head><section className="mid">{tools}</section></div></div>;
  }
  return <PropertyRoom role="owner" desk={desk} initialTab={tab} initialPart={part} initialHouse={house} initialBatch={batch} shortList={shortList} ownerTools={tools} />;
}
