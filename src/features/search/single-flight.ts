import { VoyageError } from "./voyage";

// Server only. Lets callers in the same process share one run of the same work. It only saves provider calls: what may
// be written is decided in the database, under a lock, so runs in other processes are still safe.

// On globalThis, so that separately bundled parts of the server see the same runs.
const globalForRuns = globalThis as unknown as { devtrackRuns?: Map<string, Promise<unknown>> };
const running = (globalForRuns.devtrackRuns ??= new Map());

const abandoned = () => new VoyageError("The request to Voyage was abandoned.", "aborted");

/** Waits for another caller's run, but no longer than this caller's signal allows. The run itself goes on. */
function join<T>(run: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return run;
  if (signal.aborted) return Promise.reject(abandoned());
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(abandoned());
    signal.addEventListener("abort", stop, { once: true });
    run.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/**
 * `join`: if a run with this key is in progress, take its outcome, its failure included, instead of running `work`.
 * `offer`: always run `work`, so that nobody else's time limit or cancellation applies to it.
 * Either way, a run of `work` is there for others to join.
 */
export type Sharing = "join" | "offer";

/** `key` must name the input of the work too, so that nobody is handed the result of older input. */
export function singleFlight<T>(key: string, sharing: Sharing, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const current = running.get(key) as Promise<T> | undefined;
  if (current) return sharing === "join" ? join(current, signal) : work();
  const run = work().finally(() => running.delete(key));
  running.set(key, run);
  return run;
}
