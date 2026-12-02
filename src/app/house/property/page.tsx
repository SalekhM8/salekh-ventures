import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { mayUseLiveHouse, SESSION_COOKIE } from "@/lib/houseAuth";

/* A HOLDING PAGE, not the Property room. The room's screens are designed (white-house/design/property/) and wait
   for the owner's sign-off before any of them is coded (BRIEF.md, standing instruction 9). Until then a signed-in
   client lands here, and nobody else does: without a session this goes to sign-in. */
export const metadata = { title: "Property | The White House", robots: { index: false, follow: false } };

export default async function PropertyPage() {
  const identity = mayUseLiveHouse((await cookies()).get(SESSION_COOKIE)?.value);
  if (!identity) redirect("/house/sign-in");
  return (
    <main className="flex min-h-dvh items-center justify-center bg-[#FBF3EE] px-4 text-[#1A1310]">
      <div className="w-full max-w-md rounded-3xl border border-[#E9D3C8] bg-white p-7">
        <h1 className="font-[family-name:var(--font-fraunces)] text-4xl font-light tracking-tight">Property.</h1>
        <p className="mt-3 text-[15px] leading-relaxed text-[#4a3b34]">You are signed in. Your Property room is being set up and will open here.</p>
      </div>
    </main>
  );
}
