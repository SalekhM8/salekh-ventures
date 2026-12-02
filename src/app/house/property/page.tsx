import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { OwnerTools } from "@/components/property/OwnerTools";
import { PropertyRoom } from "@/components/property/PropertyRoom";
import { mayUseLiveHouse, SESSION_COOKIE } from "@/lib/houseAuth";
import { identitiesFor, ownerTenant } from "@/lib/houseMembers";
import "./property.css";

/* A client's Property room. The session decides everything: nobody without one gets past sign-in, someone who
   signed up and is not approved goes to the holding page, a client sees their own room, and the owner sees the
   room of whichever client's tenant their session is on (with the two things only the owner does: loading a list,
   and moving between tenants). */
export const metadata = { title: "Property | The White House", robots: { index: false, follow: false } };

export default async function PropertyPage({ searchParams }: { searchParams: Promise<{ house?: string }> }) {
  const { house } = await searchParams;
  const identity = mayUseLiveHouse((await cookies()).get(SESSION_COOKIE)?.value);
  if (!identity) redirect("/house/sign-in");
  if (identity.role === "pending") redirect("/house/pending");
  if (identity.role === "client") return <PropertyRoom role="client" who={identity.email} initialHouse={house ?? null} />;
  // The owner. Their own tenant has no Property room: they choose a client's.
  const home = ownerTenant(process.env);
  const tenants = identitiesFor(identity.email, process.env).map((i) => i.tenant).filter((t) => t !== home);
  return (
    <>
      <div className="prop" style={{ minHeight: 0 }}><OwnerTools here={identity.tenant} home={home} tenants={tenants} /></div>
      {identity.tenant !== home && <PropertyRoom role="owner" who={`${identity.email} (owner, viewing ${identity.tenant})`} initialHouse={house ?? null} />}
    </>
  );
}
