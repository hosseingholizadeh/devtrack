// Stand-ins for the embedding provider. Nothing here calls Voyage.
import { EMBEDDING_DIMENSIONS } from "@/features/search/schema";
import { EMBEDDING_MODEL_ID, VoyageError, type EmbeddingProvider, type VoyageErrorCode } from "@/features/search/voyage";

/** A unit vector along one axis. */
export const axis = (at: number) => Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i === at ? 1 : 0));

/**
 * A provider that records what it was asked to embed. `before` runs inside each call: edit the project there, wait, or
 * throw.
 */
export function fakeProvider({
  model = EMBEDDING_MODEL_ID,
  before,
}: { model?: string; before?: (texts: readonly string[]) => unknown } = {}) {
  const calls: string[][] = [];
  const provider: EmbeddingProvider = {
    model,
    dimensions: EMBEDDING_DIMENSIONS,
    async embed(texts) {
      calls.push([...texts]);
      await before?.(texts);
      return texts.map((_, at) => axis(at));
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
