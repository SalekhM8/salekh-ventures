import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Accounts } from "@/components/property/Accounts";
import { mayUseLiveHouse, SESSION_COOKIE } from "@/lib/houseAuth";
import { identitiesFor, ownerTenant } from "@/lib/houseMembers";
import "../property/property.css";

/* The owner's list of sign-ups. Only the owner, on their own tenant: the accounts live in the owner's database. */
export const metadata = { title: "Sign-ups | The White House", robots: { index: false, follow: false } };

export default async function AccountsPage() {
  const identity = mayUseLiveHouse((await cookies()).get(SESSION_COOKIE)?.value);
  if (!identity) redirect("/house/sign-in");
  const home = ownerTenant(process.env);
  if (identity.role !== "owner" || identity.tenant !== home) redirect(identity.role === "owner" ? "/house/property" : identity.role === "client" ? "/house/property" : "/house/pending");
  const tenants = identitiesFor(identity.email, process.env).map((i) => i.tenant).filter((t) => t !== home);
  return <Accounts tenants={tenants} />;
}
