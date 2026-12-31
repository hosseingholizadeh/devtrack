// Removes secrets and connection details from anything the verification prints or writes. Known values are removed
// first; the patterns catch what was never registered, such as an error object that was dumped whole.

const PATTERNS = [
  [/postgres(?:ql)?:\/\/[^\s'"`]+/g, "[redacted-url]"],
  [/\b[a-z0-9.-]+\.neon\.tech\b/gi, "[redacted-host]"],
  [/\bep-[a-z0-9]+(?:-[a-z0-9]+)+/g, "[redacted-endpoint]"],
  [/\bnapi_[A-Za-z0-9]+/g, "[redacted-api-key]"],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]+/g, "$1[redacted]"],
  [/(better-auth\.session_token=)[^;\s"']+/g, "$1[redacted]"],
  // pg's cancel key, which a dumped client shows.
  [/(secretKey['"]?\s*[:=]\s*)(<Buffer[^>]*>|-?\d+|'[^']*'|"[^"]*")/g, "$1[redacted]"],
  [/((?:password|token|secret|apiKey|api_key|authorization|cookie)['"]?\s*[:=]\s*)('[^']*'|"[^"]*"|<Buffer[^>]*>)/gi, "$1[redacted]"],
  [/((?:host|hostname|servername|user)['"]?\s*:\s*)('[^']*'|"[^"]*")/g, "$1[redacted]"],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[redacted-email]"],
  [/\b(?!127\.0\.0\.1\b)(?!0\.0\.0\.0\b)(?:\d{1,3}\.){3}\d{1,3}\b/g, "[redacted-ip]"],
  [/\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b|\b(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?/gi, "[redacted-ip]"],
];

export function createRedactor() {
  const secrets = new Set();
  return {
    add(...values) {
      for (const value of values) if (typeof value === "string" && value.length >= 4) secrets.add(value);
    },
    redact(text) {
      let out = String(text);
      for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.replaceAll(secret, "[redacted]");
      for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
      return out;
    },
  };
}

/** An error no handler expected is reported by class and code alone: Node would print the whole object. */
export function handleCrashes(exit = (code) => process.exit(code)) {
  const report = (kind) => (error) => {
    const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
    const name = matches(error?.name, /^[A-Za-z]{1,60}$/) ? error.name : "Error";
    const code = matches(error?.code, /^[A-Za-z0-9_]{1,40}$/) ? ` ${error.code}` : "";
    process.stderr.write(`Stopped: unexpected ${kind}: ${name}${code}\n`);
    exit(1);
  };
  process.on("uncaughtException", report("exception"));
  process.on("unhandledRejection", report("rejection"));
}
