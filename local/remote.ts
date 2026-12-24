// The connection to the remote ToolSnap server (streamable HTTP, JSON
// responses). One session per companion process: `initialize` is sent once,
// identified as toolsnap-local/<version>, and the Mcp-Session-Id the server
// hands back is echoed on every later call.
//
// The API key travels only in the Authorization header of these requests.
// It is never part of a message, an error or a log line.

import { MAX_CHARGE_CAPABILITY, MAX_CHARGE_META_KEY } from "../src/x402/max-charge.js";

export type RpcResponse = {
  jsonrpc?: string;
  id?: unknown;
  result?: Record<string, unknown> & { content?: { type: string; text?: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> };
  error?: { code: number; message: string; data?: unknown };
};

export interface RemoteOptions {
  url: string;
  version: string;
  apiKey?: string;
  /** The real fetch: the tools themselves run with network access disabled. */
  fetch: typeof fetch;
  /** Per tool call (ms). Default 120 s. */
  timeoutMs?: number;
  /** For the session handshake and tools/list (ms). Default 5 s: a remote that does not answer must not hold up the local tools. */
  startupTimeoutMs?: number;
}

/** The server no longer knows our session (404, or "session not found"). */
class SessionLost extends Error {}

/**
 * The request certainly never reached the server's tools: the handshake
 * failed, or no connection was made. Any other failure (a timeout, a cut
 * connection, an unreadable answer) may come after the server ran the call
 * and charged it.
 */
export class NotDelivered extends Error {}

/** The client cancelled the call before it was sent, or before it was sent again to a server that had lost the session. */
export class Cancelled extends NotDelivered {
  constructor() {
    super("The call was cancelled.");
  }
}

/** Failures of fetch from before a connection exists, so before any byte of the body is sent. */
const NO_CONNECTION = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
function neverConnected(err: unknown): boolean {
  const cause = (err as { cause?: { code?: unknown; errors?: unknown } } | null)?.cause;
  if (!cause || typeof cause !== "object") return false;
  // One error per address tried: all of them must be of this kind.
  if (Array.isArray(cause.errors) && cause.errors.length) return cause.errors.every((e) => NO_CONNECTION.has(String((e as { code?: unknown } | null)?.code)));
  return NO_CONNECTION.has(String(cause.code));
}

export const DEFAULT_REMOTE = "https://mcp.toolsnap.app/mcp";
export const CLIENT_NAME = "toolsnap-local";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** An API key anywhere in a URL (path, query, fragment, user), or what the server takes for one, also written with %XX, once or several times. */
function carriesApiKey(url: string): boolean {
  let s = url;
  for (let before = ""; s !== before; ) {
    before = s;
    s = s.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
  return /sk_(live|test)_|\/mcp\/sk_/i.test(s);
}

/**
 * https only, except a loopback host (for tests and `wrangler dev`). The API
 * key goes in its own variable or file, not in the URL. No message shows the
 * value.
 */
export function checkRemoteUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  let u: URL | null = null;
  try {
    u = new URL(raw);
  } catch {
    /* said below */
  }
  if (carriesApiKey(u?.href ?? raw)) {
    return { ok: false, error: `TOOLSNAP_REMOTE must not carry an API key. Put the key in TOOLSNAP_API_KEY or in ~/.config/toolsnap/api-key, and leave only the address in TOOLSNAP_REMOTE (${DEFAULT_REMOTE}).` };
  }
  if (!u) return { ok: false, error: `TOOLSNAP_REMOTE is not a URL. It is an address such as ${DEFAULT_REMOTE}.` };
  if (u.username || u.password) return { ok: false, error: "TOOLSNAP_REMOTE must not carry a user or password." };
  if (u.protocol === "https:") return { ok: true, url: u.href };
  if (u.protocol === "http:" && LOOPBACK.has(u.hostname)) return { ok: true, url: u.href };
  return { ok: false, error: `TOOLSNAP_REMOTE must be https (plain http only to localhost): ${u.origin}` };
}

/**
 * Why a fetch failed, for the person who has to fix it. fetch only says
 * "fetch failed"; the reason (DNS, refused, timed out, TLS) is in err.cause,
 * which for a host with several addresses is an AggregateError with an empty
 * message and one error per address. The API key is taken out, whatever the
 * text says, and so is this machine's own address.
 */
export function fetchFailure(err: unknown, apiKey?: string): string {
  type Cause = { message?: unknown; code?: unknown; errors?: unknown; cause?: unknown };
  const reasons: string[] = [];
  const add = (e: unknown) => {
    const { message, code } = (typeof e === "object" && e ? e : { message: e }) as Cause;
    const m = typeof message === "string" ? message : "";
    const c = typeof code === "string" ? code : "";
    const reason = c && !m.includes(c) ? (m ? `${c}: ${m}` : c) : m;
    if (reason && !reasons.includes(reason)) reasons.push(reason);
  };
  let cause = (err as Cause | null)?.cause;
  for (let depth = 0; cause && depth < 3; depth++) {
    const { errors, cause: next } = cause as Cause;
    if (Array.isArray(errors) && errors.length) errors.forEach(add);
    else add(cause);
    cause = next;
  }
  let out = err instanceof Error ? err.message : String(err);
  if (reasons.length) out += ` (${reasons.join("; ")})`;
  if (apiKey) out = out.split(apiKey).join("[API key]");
  return out
    .replace(/\bsk_[\w-]+/g, "[API key]")
    .replace(/ - Local \([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 500);
}

export class Remote {
  readonly url: string;
  private sessionId: string | null = null;
  private init: Promise<void> | null = null;
  private n = 0;
  private toolsCache: Promise<unknown[]> | null = null;
  /** The server of the current session said it enforces a maximum sent by the client (src/x402/max-charge.ts). */
  private maxCharge = false;
  /** When it said so, and the re-reading of it under way. */
  private announcedAt = 0;
  private rereading: Promise<void> | null = null;

  constructor(private opts: RemoteOptions) {
    this.url = opts.url;
  }

  get hasApiKey(): boolean {
    return !!this.opts.apiKey;
  }

  private headers(sessionId: string | null): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "User-Agent": `${CLIENT_NAME}/${this.opts.version}`,
    };
    if (this.opts.apiKey) h.Authorization = `Bearer ${this.opts.apiKey}`;
    if (sessionId) h["Mcp-Session-Id"] = sessionId;
    return h;
  }

  /**
   * POST one JSON-RPC message; null for a notification (202). `onSent` runs
   * once the body has been handed to fetch, whatever happens next.
   * Redirects are errors: the body never goes to another address.
   */
  async post(message: Record<string, unknown>, timeoutMs = this.opts.timeoutMs ?? 120_000, onSent?: () => void): Promise<RpcResponse | null> {
    let res: Response;
    // `initialize` opens a session: it never goes inside another one.
    const sessionId = message.method === "initialize" ? null : this.sessionId;
    const hadSession = sessionId !== null;
    try {
      const pending = this.opts.fetch(this.url, {
        method: "POST",
        headers: this.headers(sessionId),
        body: JSON.stringify(message),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      onSent?.();
      res = await pending;
    } catch (err) {
      const failure = fetchFailure(err, this.opts.apiKey);
      const redirected = /redirect/i.test(failure);
      const why = (err as Error)?.name === "TimeoutError" ? `no answer in ${Math.round(timeoutMs / 1000)} s` : redirected ? "it answered with a redirect, which is not followed" : failure;
      const message = `Could not reach ToolSnap at ${new URL(this.url).origin}: ${why}`;
      throw redirected || neverConnected(err) ? new NotDelivered(message) : new Error(message);
    }
    // Refused at the door (a rate limit, a firewall, a body too large) without
    // reaching the tools, which always answer in JSON-RPC. 408 and 5xx say nothing.
    const Refused = res.status >= 400 && res.status < 500 && res.status !== 408 ? NotDelivered : Error;
    if (res.status >= 300 && res.status < 400) throw new NotDelivered(`Could not reach ToolSnap at ${new URL(this.url).origin}: it answered with a redirect, which is not followed`);
    if (hadSession && res.status === 404) throw new SessionLost("session lost");
    const sid = res.headers.get("mcp-session-id");
    // Only `initialize` gives a session: a slow answer from the previous one must not bring it back.
    if (sid && message.method === "initialize") this.sessionId = sid;
    if (res.status === 202) return null;
    const body = await res.text();
    if (!body.trim()) {
      if (res.ok) return null;
      throw new Refused(`ToolSnap answered HTTP ${res.status} with no body.`);
    }
    const json = (res.headers.get("content-type") ?? "").includes("text/event-stream") ? lastSseData(body) : body;
    let parsed: RpcResponse;
    try {
      parsed = JSON.parse(json) as RpcResponse;
    } catch {
      throw new Refused(`ToolSnap answered HTTP ${res.status} with something that is not JSON-RPC.`);
    }
    // JSON, but not an answer to this message (an edge's own error page, say).
    const isObject = (v: unknown) => typeof v === "object" && v !== null;
    if (message.id !== undefined && !(isObject(parsed) && (isObject(parsed.result) || isObject(parsed.error)))) {
      throw new Refused(`ToolSnap answered HTTP ${res.status} with something that is not JSON-RPC.`);
    }
    if (hadSession && parsed.error && /session/i.test(parsed.error.message) && /not found|unknown|expired/i.test(parsed.error.message)) throw new SessionLost("session lost");
    return parsed;
  }

  /**
   * One request in the session. If the server forgot the session, it is opened again once and the request repeated.
   * `signal` is looked at right before each of the two is sent, never after: a request on its way is not cut.
   */
  async request(method: string, params?: unknown, timeoutMs?: number, onSent?: () => void, signal?: AbortSignal): Promise<RpcResponse> {
    await this.openFor(params, signal);
    try {
      return await this.raw(method, params, timeoutMs, onSent);
    } catch (err) {
      if (!(err instanceof SessionLost)) throw err;
      this.sessionId = null;
      this.init = null;
      await this.openFor(params, signal);
      try {
        return await this.raw(method, params, timeoutMs, onSent);
      } catch (again) {
        if (again instanceof SessionLost) throw new NotDelivered("ToolSnap lost the session twice in a row. Try again later.");
        throw again;
      }
    }
  }

  private async raw(method: string, params?: unknown, timeoutMs?: number, onSent?: () => void): Promise<RpcResponse> {
    const r = await this.post({ jsonrpc: "2.0", id: `local-${++this.n}`, method, ...(params === undefined ? {} : { params }) }, timeoutMs, onSent);
    if (!r) throw new Error(`ToolSnap sent no answer to ${method}.`);
    return r;
  }

  /** ensureInit for a request: if it fails, the request itself was never sent. */
  private async handshake(): Promise<void> {
    try {
      await this.ensureInit();
    } catch (err) {
      throw new NotDelivered(err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Opens the session for a request. Between the moment a call was given its
   * maximum and now, the session may have been opened again (by this call or
   * by another at the same time) with another version of the server: a call
   * that carries a maximum is not sent to one that would ignore it. Nor is a
   * call sent that was cancelled meanwhile.
   */
  private async openFor(params: unknown, signal?: AbortSignal): Promise<void> {
    await this.handshake().catch((err) => {
      throw signal?.aborted ? new Cancelled() : err;
    });
    if (signal?.aborted) throw new Cancelled();
    const meta = (params as { _meta?: Record<string, unknown> } | undefined)?._meta;
    if (meta && MAX_CHARGE_META_KEY in meta && !this.maxCharge) {
      throw new NotDelivered("ToolSnap's server changed during this call and no longer says that it enforces a maximum charge. The call was not run; try it again.");
    }
  }

  /**
   * Whether the server announced, in its handshake, that it enforces a maximum
   * charge on the account rail. Rejects if it cannot be reached. An answer
   * older than `maxAgeMs` is asked for again, by opening another session: the
   * server does not end the sessions when its version changes. Until the new
   * one is open, and if it cannot be opened, other calls go on in the old one.
   */
  async enforcesMaxCharge(maxAgeMs = Infinity): Promise<boolean> {
    await this.handshake();
    if (Date.now() - this.announcedAt > maxAgeMs) {
      this.rereading ??= this.open().finally(() => {
        this.rereading = null;
      });
      try {
        await this.rereading;
      } catch (err) {
        throw new NotDelivered(err instanceof Error ? err.message : String(err));
      }
    }
    return this.maxCharge;
  }

  /** The handshake: opens a session and reads what the server announces. */
  private async open(): Promise<void> {
    const r = await this.raw(
      "initialize",
      { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: CLIENT_NAME, version: this.opts.version } },
      this.startupMs,
    );
    if (r.error) throw new Error(`ToolSnap refused the connection: ${r.error.message}`);
    const caps = r.result?.capabilities as { experimental?: Record<string, { version?: unknown; unit?: unknown } | undefined> } | undefined;
    const announced = caps?.experimental?.[MAX_CHARGE_META_KEY];
    this.maxCharge = announced?.version === MAX_CHARGE_CAPABILITY.version && announced.unit === MAX_CHARGE_CAPABILITY.unit;
    this.announcedAt = Date.now();
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, this.startupMs);
  }

  private get startupMs(): number {
    return this.opts.startupTimeoutMs ?? 5000;
  }

  ensureInit(): Promise<void> {
    if (!this.init) {
      this.init = this.open();
      // A failed handshake is retried on the next call, from scratch: a
      // session id from its first half is not sent again.
      this.init.catch(() => {
        this.init = null;
        this.sessionId = null;
      });
    }
    return this.init;
  }

  /** The remote tools/list, fetched once per process (retried if it failed). */
  listTools(): Promise<unknown[]> {
    if (!this.toolsCache) {
      this.toolsCache = (async () => {
        const r = await this.request("tools/list", undefined, this.startupMs);
        if (r.error) throw new Error(r.error.message);
        const tools = (r.result as { tools?: unknown[] } | undefined)?.tools;
        return Array.isArray(tools) ? tools : [];
      })();
      this.toolsCache.catch(() => {
        this.toolsCache = null;
      });
    }
    return this.toolsCache;
  }

  /** `onSent` runs each time the call's body is handed to fetch (retries included). Once `signal` is aborted, it is not handed again. */
  callTool(name: string, args: Record<string, unknown>, meta?: Record<string, unknown>, onSent?: () => void, signal?: AbortSignal): Promise<RpcResponse> {
    return this.request("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) }, undefined, onSent, signal);
  }
}

function lastSseData(body: string): string {
  let last = "";
  for (const line of body.split(/\r?\n/)) if (line.startsWith("data:")) last = line.slice(5).trim();
  return last;
}
