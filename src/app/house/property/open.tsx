import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Bar, Head, type Tab } from "@/components/property/common";
import { ROOM } from "@/components/property/tabs";
import { OwnerTools } from "@/components/property/OwnerTools";
import { PropertyRoom } from "@/components/property/PropertyRoom";
import { mayUseLiveHouse, SESSION_COOKIE } from "@/lib/houseAuth";
import { identitiesFor, ownerTenant } from "@/lib/houseMembers";
import "./property.css";

/* A client's Property room, opened on one of its tabs. The session decides everything: nobody without one gets past
   sign-in, someone who signed up and is not approved goes to the holding page, a client sees their own room, and the
   owner sees the room of whichever client's tenant their session is on (with the two things only the owner does:
   loading a list, and moving between tenants). */
export async function openRoom({ tab = "leads", part = "settings", house = null, batch = null, shortList = false }: { tab?: Tab; part?: "settings" | "wording"; house?: string | null; batch?: string | null; shortList?: boolean }) {
  const identity = mayUseLiveHouse((await cookies()).get(SESSION_COOKIE)?.value);
  if (!identity) redirect("/house/sign-in");
  if (identity.role === "pending") redirect("/house/pending");
  // The small word beside the wordmark: the room's own name, as the session knows it.
  const tag = identity.tenant.replace(/-/g, " ");
  if (identity.role === "client") return <PropertyRoom role="client" tag={tag} initialTab={tab} initialPart={part} initialHouse={house} initialBatch={batch} shortList={shortList} />;
  // The owner. Their own tenant has no Property room: they choose a client's.
  const home = ownerTenant(process.env);
  const tenants = identitiesFor(identity.email, process.env).map((i) => i.tenant).filter((t) => t !== home);
  const tools = <OwnerTools here={identity.tenant} home={home} tenants={tenants} />;
  if (identity.tenant === home) {
    if (tab !== "leads" || part !== "settings") redirect("/house/property");
    return <div className={ROOM}><div className="wrap"><Bar tag="Owner" /><Head title="Property rooms">Each client has a room of their own.</Head><section className="mid">{tools}</section></div></div>;
  }
  return <PropertyRoom role="owner" tag={tag} initialTab={tab} initialPart={part} initialHouse={house} initialBatch={batch} shortList={shortList} ownerTools={tools} />;
}
