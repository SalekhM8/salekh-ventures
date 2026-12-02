import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { HouseLoader } from "@/components/house3d/HouseLoader";
import { mayUseLiveHouse, SESSION_COOKIE } from "@/lib/houseAuth";

// Design prototype for sign off. It runs a sample simulation in the browser:
// no real agents, no real data. The built version reads the real event stream.
export const metadata = {
  title: "The White House (design prototype)",
  robots: { index: false, follow: false },
};

export default async function HousePage() {
  const identity = mayUseLiveHouse((await cookies()).get(SESSION_COOKIE)?.value);
  // A client has one room and never loads the house.
  if (identity?.role === "client") redirect("/house/property");
  // Someone who signed up and has not been approved sees the holding page and nothing else.
  if (identity?.role === "pending") redirect("/house/pending");
  return <HouseLoader owner={identity?.role === "owner"} />;
}
