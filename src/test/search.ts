// Stand-ins for the embedding provider. Nothing here calls Voyage.
import { EMBEDDING_DIMENSIONS } from "@/features/search/schema";
import { EMBEDDING_MODEL_ID, VoyageError, type EmbeddingProvider, type VoyageErrorCode } from "@/features/search/voyage";

/** A unit vector along one axis. */
export const axis = (at: number) => Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i === at ? 1 : 0));

/** A unit vector whose cosine similarity to `axis(0)` is `similarity`. */
export const near = (similarity: number) => {
  const vector: number[] = axis(0);
  vector[0] = similarity;
  vector[1] = Math.sqrt(1 - similarity ** 2);
  return vector;
};

/**
 * A provider that records what it was asked to embed. `before` runs inside each call: edit the project there, wait, or
 * throw.
 */
export function fakeProvider({
  model = EMBEDDING_MODEL_ID,
  before,
  vectorFor = (_, at) => axis(at),
}: {
  model?: string;
  before?: (texts: readonly string[]) => unknown;
  vectorFor?: (text: string, at: number) => number[];
} = {}) {
  const calls: string[][] = [];
  const provider: EmbeddingProvider = {
    model,
    dimensions: EMBEDDING_DIMENSIONS,
    async embed(texts) {
      calls.push([...texts]);
      await before?.(texts);
      return texts.map(vectorFor);
    },
  };
  return { provider, calls };
}

export const failingProvider = (code: VoyageErrorCode) =>
  fakeProvider({
    before: () => {
      throw new VoyageError("refused", code);
    },
  });

/** A promise and its resolver, to hold a call open. */
export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}
