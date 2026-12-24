// Splits one project into the pieces that are embedded. Every chunk starts with the project name, so that a piece of
// a long description still says what it belongs to.
import { createHash } from "node:crypto";

/** Bump when the output of `chunkProject` changes: it is part of every content hash. */
export const CHUNKER_VERSION = "1";
/** Characters (code points) per chunk, the name line included. */
export const TARGET_CHARS = 800;
export const OVERLAP_CHARS = 120;

const length = (text) => Array.from(text).length;

/** Cuts `text` at the coarsest boundary that gets every piece within `limit`: paragraph, sentence, word, character. */
function pieces(text, limit, level = 0) {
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
function tail(text, limit) {
  const words = text.split(/\s+/);
  let kept = "";
  for (let at = words.length - 1; at >= 0; at--) {
    const longer = kept ? `${words[at]} ${kept}` : words[at];
    if (length(longer) > limit) break;
    kept = longer;
  }
  return kept;
}

const hash = (content) => createHash("sha256").update(`${CHUNKER_VERSION}\n${content}`).digest("hex");

/**
 * @param {{ name: string, description?: string | null }} project
 * @returns {{ chunkIndex: number, content: string, contentHash: string, chunkerVersion: string }[]}
 */
export function chunkProject({ name, description }, { targetChars = TARGET_CHARS, overlapChars = OVERLAP_CHARS } = {}) {
  const title = name?.trim();
  if (!title) throw new RangeError("A project needs a name.");
  const header = `Project: ${title}`;
  const body = (description ?? "").replace(/\r\n?/g, "\n").trim();
  // Room for the description once the name line and the line break after it are counted.
  const room = targetChars - length(header) - 1;
  if (room <= overlapChars + 1) throw new RangeError("The target size is too small for this project name.");

  const bodies = [];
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

  return bodies.map((text, chunkIndex) => {
    const content = text ? `${header}\n${text}` : header;
    return { chunkIndex, content, contentHash: hash(content), chunkerVersion: CHUNKER_VERSION };
  });
}
