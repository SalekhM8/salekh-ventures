import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Settings } from "@/components/property/Settings";
import { mayUseLiveHouse, SESSION_COOKIE } from "@/lib/houseAuth";
import { ownerTenant } from "@/lib/houseMembers";
import "../property.css";

/* The client's own settings. The client changes them; the owner, in a client's room, reads them and may stop everything. */
export const metadata = { title: "Settings | The White House", robots: { index: false, follow: false } };

export default async function SettingsPage() {
  const identity = mayUseLiveHouse((await cookies()).get(SESSION_COOKIE)?.value);
  if (!identity) redirect("/house/sign-in");
  if (identity.role === "pending") redirect("/house/pending");
  // The owner's own tenant has no Property room, so no settings of this kind.
  if (identity.role === "owner" && identity.tenant === ownerTenant(process.env)) redirect("/house/property");
  return <Settings role={identity.role === "client" ? "client" : "owner"} who={identity.role === "client" ? identity.email : `${identity.email} (owner, viewing ${identity.tenant})`} />;
}
