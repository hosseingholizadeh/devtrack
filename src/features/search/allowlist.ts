// `SEMANTIC_SEARCH_OWNER_IDS`: whose projects may be sent to the embedding provider, for search and for the backfill.
// It fails closed: unset, blank and unreadable values allow nobody. Everyone is allowed only by saying so, with "*".

/** "*": every owner. Otherwise the allowed owner ids, in lower case; possibly none. */
export type Allowlist = "*" | readonly string[];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** "*" counts only on its own: in a list it is one more invalid entry, so that a typo cannot widen the list. */
export function readAllowlist(value: string | undefined): Allowlist {
  const listed = value?.trim().toLowerCase() ?? "";
  if (listed === "*") return "*";
  return [...new Set(listed.split(/[\s,]+/).filter((entry) => UUID.test(entry)))];
}

export const isAllowed = (allowlist: Allowlist, ownerId: string) =>
  allowlist === "*" || allowlist.includes(ownerId.toLowerCase());
