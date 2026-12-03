import { openRoom } from "../open";

/* The client's own settings: the Settings tab of the room. The client changes them; the owner, in a client's room, reads them and may stop everything. */
export const metadata = { title: "Settings | The White House", robots: { index: false, follow: false } };

export default function SettingsPage() {
  return openRoom({ tab: "settings" });
}
