// Preloaded into the companion (node --import): records every attempt to open
// a connection or resolve a name, on any API a tool could reach.
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import dgram from "node:dgram";
const note = (what) => process.stderr.write(`NETATTEMPT ${what}\n`);
const wrap = (obj, name, label) => {
  const orig = obj[name];
  obj[name] = function (...a) {
    note(label);
    return orig.apply(this, a);
  };
};
wrap(net.Socket.prototype, "connect", "net.Socket.connect");
wrap(net, "connect", "net.connect");
wrap(tls, "connect", "tls.connect");
wrap(dns, "lookup", "dns.lookup");
wrap(dns, "resolve", "dns.resolve");
wrap(dns.promises, "lookup", "dns.promises.lookup");
wrap(http, "request", "http.request");
wrap(https, "request", "https.request");
wrap(dgram, "createSocket", "dgram.createSocket");
const f = globalThis.fetch;
globalThis.fetch = function (...a) {
  note("fetch(spy)");
  return f.apply(this, a);
};
