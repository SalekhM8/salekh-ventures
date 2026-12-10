/* The two things a page on the server needs of the room without drawing it: which tabs there are, and the class its pages stand under. */
import { frauncesOptical } from "@/lib/fontsOptical";
import type { Tab } from "./common";

/** A tab of the Property room, as an address may name it. */
export const isTab = (value: unknown): value is Tab => value === "desk" || value === "unsold" || value === "today" || value === "leads" || value === "inbox" || value === "pipeline" || value === "settings";

/** The class of every page in the room's look: the stylesheet's root, with the room's own serif. */
export const ROOM = `prop ${frauncesOptical.variable}`;
