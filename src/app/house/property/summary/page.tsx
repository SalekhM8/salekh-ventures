import { openRoom } from "../open";

/* The weekly summaries of a client's room: part of its Today tab. Read by the client, and by the owner in that client's room. */
export const metadata = { title: "Your week | The White House", robots: { index: false, follow: false } };

export default function SummaryPage() {
  return openRoom({ tab: "today" });
}
