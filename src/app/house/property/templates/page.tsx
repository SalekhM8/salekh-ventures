import { openRoom } from "../open";

/* The client's own wording for emails and letters: the second part of the room's Settings tab. The client edits; the owner, in a client's room, may read. */
export const metadata = { title: "Your wording | The White House", robots: { index: false, follow: false } };

export default function TemplatesPage() {
  return openRoom({ tab: "settings", part: "wording" });
}
