/** Shared client configuration for PixelVault API calls. */
export interface PixelVaultClientOptions {
  /** PixelVault secret API key. Falls back to `process.env.PIXELVAULT_API_KEY`. */
  apiKey?: string;
  /** Override the API origin. Defaults to `"https://api.pixelvault.dev"`. */
  baseUrl?: string;
  /** Custom `fetch` implementation (tests, proxies). Defaults to `globalThis.fetch`. */
  fetch?: typeof fetch;
  /** Per-request timeout in milliseconds. Defaults to `60000`. */
  timeoutMs?: number;
}

export interface ResolvedConfig {
  apiKey: string;
  baseUrl: string;
  fetch: typeof fetch;
  timeoutMs: number;
}

/** Normalized media record returned by `persistFile` and `persistFiles`. */
export interface PersistedMedia {
  id: string;
  kind: "image" | "document" | "video" | "audio";
  url: string | null;
  brandedUrl: string | null;
  /** `brandedUrl` when a custom domain is active, otherwise `url`. */
  preferredUrl: string | null;
  mimeType: string;
  size: number | null;
  width: number | null;
  height: number | null;
  posterUrl: string | null;
  expiresAt: string | null;
  replayed: boolean;
  raw: Record<string, unknown>;
}

/** Error thrown by PixelVault operations with machine-readable code and retry hint. */
export class PixelVaultAiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfter?: number;

  constructor(
    message: string,
    opts: { code: string; status: number; retryable: boolean; retryAfter?: number },
  ) {
    super(message);
    this.name = "PixelVaultAiError";
    this.code = opts.code;
    this.status = opts.status;
    this.retryable = opts.retryable;
    this.retryAfter = opts.retryAfter;
  }
}

export const DEFAULT_BASE_URL = "https://api.pixelvault.dev";
export const DEFAULT_TIMEOUT_MS = 60_000;
export const GENERATE_TIMEOUT_MS = 180_000;

function readEnvApiKey(): string | undefined {
  return typeof process !== "undefined" ? process.env?.PIXELVAULT_API_KEY : undefined;
}

/** Resolve explicit options + `PIXELVAULT_API_KEY` environment variable. */
export function resolveConfig(options: PixelVaultClientOptions = {}): ResolvedConfig {
  const apiKey = (options.apiKey ?? readEnvApiKey() ?? "").trim();
  if (!apiKey) {
    throw new PixelVaultAiError(
      "Missing PixelVault API key. Set PIXELVAULT_API_KEY or pass apiKey in options.",
      { code: "missing_api_key", status: 401, retryable: false },
    );
  }
  return {
    apiKey,
    baseUrl: (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
    fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
}

/** Encode raw bytes as standard base64 in Node, Workers, and browsers without requiring Buffer. */
export function encodeBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function combineSignals(callerSignal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`PixelVault request timed out after ${timeoutMs}ms`, "TimeoutError"));
  }, timeoutMs);

  const onAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onAbort);
    },
  };
}

/** Send an authenticated HTTP request to the PixelVault API and unwrap JSON or throw `PixelVaultAiError`. */
export async function pvRequest<T>(
  cfg: ResolvedConfig,
  opts: {
    method: "GET" | "POST" | "PATCH" | "DELETE";
    path: string;
    query?: Record<string, string | number | undefined>;
    json?: Record<string, unknown>;
    form?: FormData;
    body?: Uint8Array;
    headers?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<T> {
  const url = new URL(`${cfg.baseUrl}${opts.path}`);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.apiKey}`,
    ...opts.headers,
  };

  let body: BodyInit | undefined;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  } else if (opts.form !== undefined) {
    body = opts.form;
  } else if (opts.body !== undefined) {
    body = opts.body as unknown as BodyInit;
  }

  const { signal, cleanup } = combineSignals(opts.signal, opts.timeoutMs ?? cfg.timeoutMs);
  let res: Response;
  try {
    res = await cfg.fetch(url.toString(), {
      method: opts.method,
      headers,
      body,
      signal,
    });
  } catch (err) {
    cleanup();
    const message = err instanceof Error ? err.message : "Network request failed";
    throw new PixelVaultAiError(message, {
      code: "network_error",
      status: 0,
      retryable: !opts.signal?.aborted,
    });
  }
  cleanup();

  const text = await res.text();
  let parsed: Record<string, unknown> | null = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const errObj = (parsed?.error ?? {}) as Record<string, unknown>;
    const code = typeof errObj.code === "string" ? errObj.code : `http_${res.status}`;
    const message =
      typeof errObj.message === "string" ? errObj.message : `PixelVault request failed (${res.status})`;
    const retryAfterRaw = res.headers.get("Retry-After");
    const retryAfter = retryAfterRaw ? Number(retryAfterRaw) : undefined;
    throw new PixelVaultAiError(message, {
      code,
      status: res.status,
      retryable: res.status === 429 || res.status >= 500,
      retryAfter: Number.isFinite(retryAfter) ? retryAfter : undefined,
    });
  }

  return (parsed ?? {}) as T;
}

/** Normalize raw API media payloads (`/v1/media`, `/v1/images`, `/v1/videos`, `/v1/audio`) into one shape. */
export function normalizePersisted(raw: Record<string, unknown>): PersistedMedia {
  const url = typeof raw.url === "string" ? raw.url : null;
  const brandedUrl = typeof raw.branded_url === "string" ? raw.branded_url : null;
  const kindRaw = raw.kind;
  const kind: PersistedMedia["kind"] =
    kindRaw === "video" || kindRaw === "audio" || kindRaw === "document" ? kindRaw : "image";

  return {
    id: String(raw.id ?? ""),
    kind,
    url,
    brandedUrl,
    preferredUrl: brandedUrl ?? url,
    mimeType: typeof raw.mime_type === "string" ? raw.mime_type : "application/octet-stream",
    size: typeof raw.size === "number" ? raw.size : null,
    width: typeof raw.width === "number" ? raw.width : null,
    height: typeof raw.height === "number" ? raw.height : null,
    posterUrl: typeof raw.poster_url === "string" ? raw.poster_url : null,
    expiresAt: typeof raw.expires_at === "string" ? raw.expires_at : null,
    replayed: raw.replayed === true,
    raw,
  };
}
