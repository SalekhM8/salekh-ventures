import { cookies } from "next/headers";
import { createHouseAccounts } from "@/lib/houseAccounts";
import { checkLinkToken, makeSession, SESSION_COOKIE, SESSION_DAYS } from "@/lib/houseAuth";

/* Opened from the emailed link. A good link sets the session cookie for the person the link was made for, and for
   nobody else: who that is was signed into the link. A client goes to their Property room; the owner to the house. */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const identity = checkLinkToken(url.searchParams.get("t"));
  const session = identity ? makeSession(identity) : null;
  if (!identity || !session) return Response.redirect(new URL("/house/sign-in?link=expired", url.origin), 303);
  (await cookies()).set(SESSION_COOKIE, session, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: SESSION_DAYS * 86400 });
  // Someone who signed up and is waiting: opening the link shows the address is theirs, which the owner needs before approving.
  if (identity.role === "pending") await createHouseAccounts(process.env, fetch).verified(identity.email);
  return Response.redirect(new URL(identity.role === "pending" ? "/house/pending" : identity.role === "client" ? "/house/property" : "/house", url.origin), 303);
}
