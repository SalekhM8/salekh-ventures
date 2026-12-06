import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { DealSheet } from "@/components/property/DealSheet";
import { ROOM } from "@/components/property/tabs";
import { isId } from "@/components/property/ids";
import { mayUseLiveHouse, SESSION_COOKIE } from "@/lib/houseAuth";
import { deskTenant } from "@/lib/houseMembers";
import "../property.css";

export const metadata = { title: "Deal sheet | The White House", robots: { index: false, follow: false } };

/* One house from the owner's desk as a single page for a buyer, with the address held back. Only the owner on their
   own desk opens it: it is theirs to print or save and send. Nothing is sent from here. */
export default async function DealPage({ searchParams }: { searchParams: Promise<{ house?: string }> }) {
  const identity = mayUseLiveHouse((await cookies()).get(SESSION_COOKIE)?.value);
  if (!identity) redirect("/house/sign-in");
  if (identity.role !== "owner" || identity.tenant !== deskTenant(process.env)) redirect("/house/property");
  const { house } = await searchParams;
  if (!isId(house)) redirect("/house/property");
  return <div className={ROOM}><DealSheet id={house} /></div>;
}
