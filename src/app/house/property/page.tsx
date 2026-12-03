import { isTab } from "@/components/property/tabs";
import { openRoom } from "./open";

export const metadata = { title: "Property | The White House", robots: { index: false, follow: false } };

export default async function PropertyPage({ searchParams }: { searchParams: Promise<{ house?: string; list?: string; batch?: string; tab?: string }> }) {
  // ?tab= opens a tab; ?house= opens one house or lead straight away; ?list=short opens the list on the short list;
  // ?batch= opens letters prepared together, to be read before the yes.
  const { house, list, batch, tab } = await searchParams;
  return openRoom({ tab: isTab(tab) ? tab : "leads", house: house ?? null, batch: batch ?? null, shortList: list === "short" });
}
