import { readCurrent } from "../control/config.js";
import type { Tx } from "../control/db.js";
import { hasPlaceholder } from "./common.js";
import { LETTER_WORDING_KEY } from "./templates.js";

/** The agreed privacy wording for this floor's letters, or null when none has been supplied. Never written by this code. */
export async function privacyWording(tx: Tx, businessId: string): Promise<string | null> {
  const stored = await readCurrent(tx, { businessId, kind: "setting", key: LETTER_WORDING_KEY });
  const text = (stored?.value as { privacy?: unknown } | undefined)?.privacy;
  return typeof text === "string" && text.trim() && !hasPlaceholder(text) ? text.trim() : null;
}
