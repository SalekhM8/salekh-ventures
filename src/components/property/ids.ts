/** A house's id, as an address may carry it. Kept apart from the screens so that a page on the server can use it. */
export const isId = (s: string | null | undefined): s is string => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
