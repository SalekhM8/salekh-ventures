/* Passes the house UI's requests to a White House runner, adding the token and the signed-in member on the server
   so neither ever reaches the browser.

   Who is asking comes from the signed session cookie (src/lib/houseAuth.ts); on a local dev server it is the owner,
   as before. Which runner the request goes to, and what may be asked of it, is decided in src/lib/houseProxy.ts from
   that session alone: the tenant inside it picks the runner, and the role picks the list of paths. */

import { cookies } from "next/headers";
import { mayUseLiveHouse, SESSION_COOKIE } from "@/lib/houseAuth";
import { createHouseAccounts } from "@/lib/houseAccounts";
import { proxyHouse } from "@/lib/houseProxy";

async function forward(request: Request, path: string[]) {
  const identity = mayUseLiveHouse((await cookies()).get(SESSION_COOKIE)?.value);
  return proxyHouse({ request, path, identity, env: process.env, fetch, accounts: createHouseAccounts(process.env, fetch) });
}

export async function GET(request: Request, { params }: { params: Promise<{ path: string[] }> }) {
  return forward(request, (await params).path);
}

export async function POST(request: Request, { params }: { params: Promise<{ path: string[] }> }) {
  return forward(request, (await params).path);
}
