"use server";

import { cookies } from "next/headers";
import { after } from "next/server";
import { checkSession, makeSession, SESSION_COOKIE, SESSION_DAYS, sessionForTenant } from "@/lib/houseAuth";
import { createLinkLimiter, planSignInLink } from "@/lib/houseSignIn";

const SITE = "https://www.salekhventures.com";

// One link a minute per address, per server instance. Counted for every address typed, on the list or not.
const limiter = createLinkLimiter();

/**
 * Emails a sign-in link to the address typed, IF it is on the server's own list (HOUSE_MEMBERS), and to nobody else.
 * Always answers the same way, whatever happened: on the list or not, sent or not, set up or not. The email itself
 * is sent after the answer has gone, so how long the answer takes says nothing either.
 */
export async function requestHouseLink(email: string): Promise<{ ok: true }> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.HOUSE_FROM_EMAIL || process.env.CONTACT_FROM_EMAIL || "Salekh Ventures <onboarding@resend.dev>";
  const plan = planSignInLink(email, { env: process.env, now: Date.now(), limiter, site: SITE });
  if (!plan || !apiKey) return { ok: true };
  after(async () => {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from,
          to: plan.to,
          subject: "Your White House sign-in link",
          text: `Open this link to sign in to the White House. It works for 15 minutes.\n\n${plan.link}\n\nIf you did not ask for this, ignore it. Nobody can sign in without opening this link.`,
        }),
      });
      // Never the address: only that it failed.
      if (!res.ok) console.error("[house] sign-in email failed:", res.status);
    } catch {
      console.error("[house] sign-in email network error");
    }
  });
  return { ok: true };
}

/**
 * The owner moves to another tenant they are listed for (their own house, or a client's). The list is read again:
 * the new session is for the member they are THERE. Anyone not listed for that tenant stays where they are.
 */
export async function switchHouseTenant(tenant: string): Promise<{ ok: boolean }> {
  const jar = await cookies();
  const current = checkSession(jar.get(SESSION_COOKIE)?.value);
  if (!current || typeof tenant !== "string") return { ok: false };
  const next = sessionForTenant(current, tenant);
  const session = next ? makeSession(next) : null;
  if (!session) return { ok: false };
  jar.set(SESSION_COOKIE, session, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: SESSION_DAYS * 86400 });
  return { ok: true };
}
