// The connection to the remote ToolSnap server (streamable HTTP, JSON
// responses). One session per companion process: `initialize` is sent once,
// identified as toolsnap-local/<version>, and the Mcp-Session-Id the server
// hands back is echoed on every later call.
//
// The API key travels only in the Authorization header of these requests.
// It is never part of a message, an error or a log line.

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
  /** Per request (ms). */
  timeoutMs?: number;
}

export const DEFAULT_REMOTE = "https://mcp.toolsnap.app/mcp";
export const CLIENT_NAME = "toolsnap-local";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** https only, except a loopback host (for tests and `wrangler dev`). */
export function checkRemoteUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, error: `TOOLSNAP_REMOTE is not a URL: ${raw}` };
  }
  if (u.username || u.password) return { ok: false, error: "TOOLSNAP_REMOTE must not carry a user or password." };
  if (u.protocol === "https:") return { ok: true, url: u.href };
  if (u.protocol === "http:" && LOOPBACK.has(u.hostname)) return { ok: true, url: u.href };
  return { ok: false, error: `TOOLSNAP_REMOTE must be https (plain http only to localhost): ${u.origin}` };
}

export class Remote {
  readonly url: string;
  private sessionId: string | null = null;
  private init: Promise<void> | null = null;
  private n = 0;
  private toolsCache: Promise<unknown[]> | null = null;

  constructor(private opts: RemoteOptions) {
    this.url = opts.url;
  }

  get hasApiKey(): boolean {
    return !!this.opts.apiKey;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "User-Agent": `${CLIENT_NAME}/${this.opts.version}`,
    };
    if (this.opts.apiKey) h.Authorization = `Bearer ${this.opts.apiKey}`;
    if (this.sessionId) h["Mcp-Session-Id"] = this.sessionId;
    return h;
  }

  /** POST one JSON-RPC message; null for a notification (202). */
  async post(message: Record<string, unknown>): Promise<RpcResponse | null> {
    let res: Response;
    try {
      res = await this.opts.fetch(this.url, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 120_000),
      });
    } catch (err) {
      const why = err instanceof Error ? (err.name === "TimeoutError" ? "timed out" : err.message) : String(err);
      throw new Error(`Could not reach ToolSnap at ${new URL(this.url).origin}: ${why}`);
    }
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    if (res.status === 202) return null;
    const body = await res.text();
    if (!body.trim()) {
      if (res.ok) return null;
      throw new Error(`ToolSnap answered HTTP ${res.status} with no body.`);
    }
    const json = (res.headers.get("content-type") ?? "").includes("text/event-stream") ? lastSseData(body) : body;
    try {
      return JSON.parse(json) as RpcResponse;
    } catch {
      throw new Error(`ToolSnap answered HTTP ${res.status} with something that is not JSON-RPC.`);
    }
  }

  async request(method: string, params?: unknown): Promise<RpcResponse> {
    await this.ensureInit();
    return this.raw(method, params);
  }

  private async raw(method: string, params?: unknown): Promise<RpcResponse> {
    const r = await this.post({ jsonrpc: "2.0", id: `local-${++this.n}`, method, ...(params === undefined ? {} : { params }) });
    if (!r) throw new Error(`ToolSnap sent no answer to ${method}.`);
    return r;
  }

  ensureInit(): Promise<void> {
    if (!this.init) {
      this.init = (async () => {
        const r = await this.raw("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: CLIENT_NAME, version: this.opts.version },
        });
        if (r.error) throw new Error(`ToolSnap refused the connection: ${r.error.message}`);
        await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
      })();
      // A failed handshake is retried on the next call.
      this.init.catch(() => {
        this.init = null;
      });
    }
    return this.init;
  }

  /** The remote tools/list, fetched once per process (retried if it failed). */
  listTools(): Promise<unknown[]> {
    if (!this.toolsCache) {
      this.toolsCache = (async () => {
        const r = await this.request("tools/list");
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

  callTool(name: string, args: Record<string, unknown>, meta?: Record<string, unknown>): Promise<RpcResponse> {
    return this.request("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
  }
}

function lastSseData(body: string): string {
  let last = "";
  for (const line of body.split(/\r?\n/)) if (line.startsWith("data:")) last = line.slice(5).trim();
  return last;
}
