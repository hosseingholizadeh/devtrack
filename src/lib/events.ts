// Operational events: one JSON line each, for counting and alerting on in the platform's logs. See
// docs/semantic-search-operations.md for the events and their fields.
//
// Only numbers, booleans and short identifiers can be recorded. A string with a space in it, or over 64 characters, is
// left out whatever its field is called, so that a name, a description, a query or a message cannot get in by mistake.
// Never pass a secret: a key looks like an identifier.

export type EventFields = Record<string, string | number | boolean | null | undefined>;

const TOKEN = /^[A-Za-z0-9_.@:-]{1,64}$/;

type Sink = (line: string) => void;
let override: Sink | undefined;

/** For tests and scripts: where lines go instead. `undefined` restores the default. */
export function setEventSink(sink: Sink | undefined): void {
  override = sink;
}

/** Never throws: what it reports about has already happened. Silent under Vitest unless a sink is set. */
export function logEvent(event: string, fields: EventFields = {}): void {
  const sink = override ?? (process.env.NODE_ENV === "test" ? undefined : console.info);
  if (!sink) return;
  const line: Record<string, string | number | boolean> = { event };
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) line[key] = value;
    else if (typeof value === "string" && TOKEN.test(value)) line[key] = value;
  }
  try {
    sink(JSON.stringify(line));
  } catch {
    // A log that cannot be written is not worth failing a request for.
  }
}

/** Whole milliseconds since a `performance.now()` reading. */
export const since = (started: number) => Math.round(performance.now() - started);
