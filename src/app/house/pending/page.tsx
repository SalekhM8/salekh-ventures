import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createHouseAccounts } from "@/lib/houseAccounts";
import { Bar, Head } from "@/components/property/common";
import { ROOM } from "@/components/property/tabs";
import { mayUseLiveHouse, SESSION_COOKIE } from "@/lib/houseAuth";
import "../property/property.css";

/* What someone sees after signing up and before the owner has approved them: this page and nothing else.
   A pending account belongs to no tenant and reaches no runner. Once approved, signing in again opens their room. */
export const metadata = { title: "Your account | The White House", robots: { index: false, follow: false } };

export default async function PendingPage() {
  const identity = mayUseLiveHouse((await cookies()).get(SESSION_COOKIE)?.value);
  if (!identity) redirect("/house/sign-in");
  if (identity.role === "client") redirect("/house/property");
  if (identity.role === "owner") redirect("/house");
  // Has the owner approved them since this session was made? Then a fresh sign-in opens their room.
  const state = await createHouseAccounts(process.env, fetch).lookup(identity.email);
  const ready = state.status === "approved";
  return (
    <div className={ROOM}>
      <div className="wrap">
        <Bar />
        <Head title={ready ? "Your account is ready." : "Your account is being set up."}>
          {ready ? "Sign in once more and your room will open." : "Thank you. We have your email address and will open your room shortly."}
        </Head>
        <div className="glass setup narrow">
          {ready
            ? <div className="actions"><a href="/house/sign-in" className="btn primary">Sign in</a></div>
            : <p className="small">There is nothing you need to do, and nothing to see here until then. You can close this page. Come back to it, or sign in again, to see whether your room is open.</p>}
        </div>
      </div>
    </div>
  );
}
