import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Summary } from "@/components/property/Summary";
import { mayUseLiveHouse, SESSION_COOKIE } from "@/lib/houseAuth";
import { ownerTenant } from "@/lib/houseMembers";
import "../property.css";

/* The weekly summaries of a client's room. Read by the client, and by the owner in that client's room. */
export const metadata = { title: "Your week | The White House", robots: { index: false, follow: false } };

export default async function SummaryPage() {
  const identity = mayUseLiveHouse((await cookies()).get(SESSION_COOKIE)?.value);
  if (!identity) redirect("/house/sign-in");
  if (identity.role === "pending") redirect("/house/pending");
  if (identity.role === "owner" && identity.tenant === ownerTenant(process.env)) redirect("/house/property");
  return <Summary who={identity.role === "client" ? identity.email : `${identity.email} (owner, viewing ${identity.tenant})`} />;
}
