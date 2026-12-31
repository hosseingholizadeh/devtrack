// Preloaded into every Node process of the local app (through NODE_OPTIONS): a TCP or TLS connection to anything but
// this machine fails. PostgreSQL drivers and `fetch` both connect through `net.Socket`. Each destination is recorded.
import { appendFileSync } from "node:fs";
import net from "node:net";

const LOCAL = new Set(["127.0.0.1", "::1", "localhost"]);
const log = process.env.VERIFY_NET_LOG;
const record = (line) => log && appendFileSync(log, `${line}\n`);

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // Node calls this with (options), (port, host) or (path), and internally with an array of the first form.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  let host;
  let port;
  if (typeof first === "object" && first !== null) {
    if (!first.path) [host, port] = [first.host || "localhost", first.port];
  } else if (Number.isInteger(Number(first))) {
    [host, port] = [typeof args[1] === "string" ? args[1] : "localhost", Number(first)];
  }
  if (host !== undefined) {
    if (!LOCAL.has(host)) {
      record(`blocked ${host}:${port}`);
      throw Object.assign(new Error("Blocked a connection to another machine"), { code: "EBLOCKED" });
    }
    record(`allowed ${host}:${port}`);
  }
  return connect.apply(this, args);
};
