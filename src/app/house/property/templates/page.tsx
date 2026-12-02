import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Templates } from "@/components/property/Templates";
import { mayUseLiveHouse, SESSION_COOKIE } from "@/lib/houseAuth";
import { ownerTenant } from "@/lib/houseMembers";
import "../property.css";

/* The client's own wording for emails and letters. The client edits; the owner, in a client's room, may read. */
export const metadata = { title: "Your wording | The White House", robots: { index: false, follow: false } };

export default async function TemplatesPage() {
  const identity = mayUseLiveHouse((await cookies()).get(SESSION_COOKIE)?.value);
  if (!identity) redirect("/house/sign-in");
  if (identity.role === "pending") redirect("/house/pending");
  // The owner's own tenant has no Property room, so no templates.
  if (identity.role === "owner" && identity.tenant === ownerTenant(process.env)) redirect("/house/property");
  return <Templates role={identity.role === "client" ? "client" : "owner"} who={identity.role === "client" ? identity.email : `${identity.email} (owner, viewing ${identity.tenant})`} />;
}
