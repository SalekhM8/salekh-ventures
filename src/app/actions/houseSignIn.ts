"use server";

import { cookies } from "next/headers";
import { after } from "next/server";
import { checkSession, makeSession, SESSION_COOKIE, SESSION_DAYS, sessionForTenant } from "@/lib/houseAuth";
import { createHouseAccounts } from "@/lib/houseAccounts";
import { createLinkLimiter, planSignIn } from "@/lib/houseSignIn";

const SITE = "https://www.salekhventures.com";

// One link a minute per address, per server instance. Counted for every address typed, on the list or not.
const limiter = createLinkLimiter();

/**
 * Emails a sign-in link to the address typed. Someone the house knows gets a link into what is theirs. Someone new
 * becomes a pending account (within the caps the owner's house keeps) and gets a link that opens a holding page and
 * nothing else, until the owner approves them. The name is a label for the owner: it is never who someone is.
 * Always answers the same way, whatever happened: known or not, sent or not, set up or not. The email itself is
 * sent after the answer has gone.
 */
export async function requestHouseLink(email: string, name?: string): Promise<{ ok: true }> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.HOUSE_FROM_EMAIL || process.env.CONTACT_FROM_EMAIL || "Salekh Ventures <onboarding@resend.dev>";
  const plan = await planSignIn({ email, name }, { env: process.env, now: Date.now(), limiter, site: SITE, accounts: createHouseAccounts(process.env, fetch) }).catch(() => null);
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
