// The embedding provider interface. Retrieval only ever sees this shape, so a real provider (Voyage AI) replaces the
// fake one without changes elsewhere:
//
//   model        identifier stored with every vector; vectors of different models are never compared
//   dimensions   length of every vector
//   embed(texts, { inputType: "document" | "query" })  ->  Promise<number[][]>, one vector per text, same order
import { createHash } from "node:crypto";
import { words } from "./text.mjs";

export const DEFAULT_DIMENSIONS = 1024;

/**
 * NOT an embedding model. It hashes words and three-letter pieces into a unit vector, so texts that share spelling
 * come out close and texts that only share meaning do not. It exists to exercise storage and retrieval without an API.
 */
export function createFakeEmbeddings({ dimensions = DEFAULT_DIMENSIONS } = {}) {
  if (!Number.isInteger(dimensions) || dimensions < 8 || dimensions > 2000) {
    throw new RangeError("Dimensions must be a whole number from 8 to 2000.");
  }

  function vector(text) {
    const values = new Array(dimensions).fill(0);
    const add = (feature, weight) => {
      const digest = createHash("sha256").update(feature).digest();
      values[digest.readUInt32BE(0) % dimensions] += digest[4] & 1 ? weight : -weight;
    };
    for (const word of words(text)) {
      add(`w:${word}`, 1);
      const padded = Array.from(` ${word} `);
      for (let at = 0; at + 3 <= padded.length; at++) add(`g:${padded.slice(at, at + 3).join("")}`, 0.5);
    }
    let norm = Math.hypot(...values);
    // Cosine distance is undefined for a zero vector: text without a single letter or digit gets a fixed one.
    if (norm === 0) {
      values[0] = 1;
      norm = 1;
    }
    return values.map((value) => value / norm);
  }

  return {
    model: `fake-hash-v1@${dimensions}`,
    dimensions,
    async embed(texts, { inputType } = {}) {
      if (inputType !== "document" && inputType !== "query") throw new TypeError("inputType must be document or query.");
      return texts.map(vector);
    },
  };
}
