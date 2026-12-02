import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createHouseAccounts } from "@/lib/houseAccounts";
import { mayUseLiveHouse, SESSION_COOKIE } from "@/lib/houseAuth";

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
    <main className="flex min-h-dvh items-center justify-center bg-[#FBF3EE] px-4 text-[#1A1310]">
      <div className="w-full max-w-md rounded-3xl border border-[#E9D3C8] bg-white p-7">
        <h1 className="font-[family-name:var(--font-fraunces)] text-4xl font-light tracking-tight">{ready ? "Your account is ready." : "Your account is being set up."}</h1>
        {ready ? (
          <>
            <p className="mt-3 text-[15px] leading-relaxed text-[#4a3b34]">Sign in once more and your room will open.</p>
            <a href="/house/sign-in" className="mt-5 flex min-h-12 w-full items-center justify-center rounded-full bg-[#1A1310] px-5 text-[15px] font-semibold text-white">Sign in</a>
          </>
        ) : (
          <>
            <p className="mt-3 text-[15px] leading-relaxed text-[#4a3b34]">
              Thank you. We have your email address and will open your room shortly. There is nothing you need to do, and nothing to see here until then.
            </p>
            <p className="mt-3 text-[14px] leading-relaxed text-[#7a6a62]">You can close this page. Come back to it, or sign in again, to see whether your room is open.</p>
          </>
        )}
      </div>
    </main>
  );
}
