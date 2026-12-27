import { logEvent } from "@/lib/events";
import type { VoyageErrorCode } from "./voyage";

// Server only. After Voyage has refused the account, searches stop asking for a while instead of failing one request
// after another. Kept in memory: each server process learns of it on its own.

/**
 * How long to hold off, per error. Only Voyage's own refusals of the account are listed: a request that timed out or was
 * abandoned, and a refused or unreadable text, say nothing about the next request.
 */
export const COOLDOWN_MS: Partial<Record<VoyageErrorCode, number>> = {
  rate_limited: 60_000,
  unauthorized: 5 * 60_000,
};
/** However long Voyage asks for, the next search may try again after this. */
export const MAX_COOLDOWN_MS = 15 * 60_000;

type Cooldown = { code: VoyageErrorCode; until: number };

// On globalThis, so that separately bundled parts of the server see the same cooldown.
const state = globalThis as unknown as { devtrackVoyageCooldown?: Cooldown };

/**
 * Does nothing for an error that is not the account's. A longer cooldown in progress is not shortened. `retryAfterMs` is
 * what Voyage asked for, which extends the usual time up to `MAX_COOLDOWN_MS`.
 */
export function startCooldown(code: VoyageErrorCode, now: Date, retryAfterMs = 0): void {
  const usual = COOLDOWN_MS[code];
  if (!usual) return;
  const duration = Math.max(usual, Math.min(retryAfterMs, MAX_COOLDOWN_MS));
  const until = now.getTime() + duration;
  if (!state.devtrackVoyageCooldown || until > state.devtrackVoyageCooldown.until) {
    state.devtrackVoyageCooldown = { code, until };
    logEvent("voyage.cooldown", { code, seconds: Math.ceil(duration / 1000) });
  }
}

/** The error being waited out, if any. */
export function activeCooldown(now: Date): VoyageErrorCode | undefined {
  const cooldown = state.devtrackVoyageCooldown;
  return cooldown && cooldown.until > now.getTime() ? cooldown.code : undefined;
}

/** For tests. */
export function resetCooldown(): void {
  delete state.devtrackVoyageCooldown;
}
