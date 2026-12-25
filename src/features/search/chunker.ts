import { createHash } from "node:crypto";

// Splits one project into the pieces that are embedded. Every chunk starts with the project name, so that a piece of
// a long description still says what it belongs to.

/** Bump when the output of `chunkProject` changes: it is part of `sourceHash`, so everything is indexed again. */
export const CHUNKER_VERSION = "1";
/** Characters (code points) per chunk, the name line included. */
export const TARGET_CHARS = 800;
export const OVERLAP_CHARS = 120;

/** The only fields of a project that are embedded, and so the only ones sent to the provider. */
export type SearchableProject = { name: string; description?: string | null };

export type Chunk = { chunkIndex: number; content: string };

const length = (text: string) => Array.from(text).length;

/** Cuts `text` at the coarsest boundary that gets every piece within `limit`: paragraph, sentence, word, character. */
function pieces(text: string, limit: number, level = 0): string[] {
  if (length(text) <= limit) return [text];
  const boundaries = [/\n\s*\n/, /(?<=[.!?؟۔])\s+|\n/, /\s+/];
  if (level === boundaries.length) {
    const characters = Array.from(text);
    const cut = [];
    for (let at = 0; at < characters.length; at += limit) cut.push(characters.slice(at, at + limit).join(""));
    return cut;
  }
  return text
    .split(boundaries[level])
    .map((part) => part.trim())
    .filter(Boolean)
    .flatMap((part) => pieces(part, limit, level + 1));
}

/** The last whole words of `text` that fit in `limit` characters. */
function tail(text: string, limit: number): string {
  const words = text.split(/\s+/);
  let kept = "";
  for (let at = words.length - 1; at >= 0; at--) {
    const longer = kept ? `${words[at]} ${kept}` : words[at];
    if (length(longer) > limit) break;
    kept = longer;
  }
  return kept;
}

/** Throws a `RangeError` for a blank name, or one too long to leave room for a description. */
export function chunkProject(
  { name, description }: SearchableProject,
  { targetChars = TARGET_CHARS, overlapChars = OVERLAP_CHARS } = {},
): Chunk[] {
  const title = name.trim();
  if (!title) throw new RangeError("A project needs a name.");
  const header = `Project: ${title}`;
  const body = (description ?? "").replace(/\r\n?/g, "\n").trim();
  // Room for the description once the name line and the line break after it are counted.
  const room = targetChars - length(header) - 1;
  if (room <= overlapChars + 1) throw new RangeError("The target size is too small for this project name.");

  const bodies: string[] = [];
  if (body && length(body) <= room) bodies.push(body);
  else if (body) {
    // Pieces leave space for the overlap, so that a chunk that repeats it still fits.
    let current = "";
    for (const piece of pieces(body, room - overlapChars - 1)) {
      const longer = current ? `${current} ${piece}` : piece;
      if (length(longer) <= room) {
        current = longer;
        continue;
      }
      bodies.push(current);
      const overlap = overlapChars > 0 ? tail(current, overlapChars) : "";
      current = overlap ? `${overlap} ${piece}` : piece;
    }
    bodies.push(current);
  } else bodies.push("");

  return bodies.map((text, chunkIndex) => ({ chunkIndex, content: text ? `${header}\n${text}` : header }));
}

/**
 * Identifies the text that a project's stored chunks were made from. PostgreSQL computes the same value from the
 * stored columns, so that a search can leave out stale chunks:
 *
 *   encode(sha256(convert_to(version || chr(31) || name || chr(31) || coalesce(description, ''), 'UTF8')), 'hex')
 *
 * Give it the values as stored, not trimmed.
 */
export function sourceHash({ name, description }: SearchableProject): string {
  return createHash("sha256").update([CHUNKER_VERSION, name, description ?? ""].join("\x1f")).digest("hex");
}
