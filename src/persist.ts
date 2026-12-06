import {
  encodeBase64,
  normalizePersisted,
  PixelVaultAiError,
  pvRequest,
  resolveConfig,
  type PersistedMedia,
  type PixelVaultClientOptions,
  type ResolvedConfig,
} from "./client.js";

/** `POST /v1/media` accepts base64 `data` up to 10 MB decoded. Larger payloads use binary endpoints. */
export const MEDIA_JSON_MAX_BYTES = 10 * 1024 * 1024;

/** Structural match for Vercel AI SDK `GeneratedFile` across v4/v5/v6/v7. */
export interface GeneratedFileLike {
  base64?: string;
  uint8Array?: Uint8Array;
  mediaType?: string;
  mimeType?: string;
}

/** Input accepted by `persistFile`: an https URL, a `data:` URI, raw base64, a `GeneratedFile`, or raw bytes. */
export type PersistInput = string | GeneratedFileLike | Uint8Array | ArrayBuffer;

export interface PersistOptions extends PixelVaultClientOptions {
  /** Filename stored in PixelVault metadata. Defaults to a URL segment or `ai-output`. */
  filename?: string;
  /** Optional folder name. */
  folder?: string;
  /** `public` (default) or `private` (returns signed URL). */
  visibility?: "public" | "private";
  /** Signature lifetime in seconds for `private` assets (60–2592000). */
  signExpiresIn?: number;
  /** Auto-delete TTL in seconds (60–2592000). Omit for a permanent file. */
  expiresIn?: number;
  /** Optional collection ID (video and audio). */
  collectionId?: string;
  /** Custom JSON metadata stored on the asset. */
  metadata?: Record<string, unknown>;
  /** Images: generate AI alt text, caption, OCR, and tags in the background. */
  describe?: boolean;
  /** Images: reuse an existing asset with identical bytes. Do not combine with `idempotencyKey`. */
  dedupe?: boolean;
  /** Video: create a social-ready H.264/AAC fast-start copy. */
  socialReady?: boolean;
  /** Audio: start transcription once stored. */
  transcribe?: boolean;
  /** MP4 video: normalize container for universal playback. */
  normalize?: boolean;
  /** Idempotency-Key header for retry-safe persistence. */
  idempotencyKey?: string;
  /** Media type override when passing raw `Uint8Array` / `ArrayBuffer` bytes. */
  mediaType?: string;
  signal?: AbortSignal;
}

function estimateBase64Bytes(b64: string): number {
  const clean = b64.replace(/\s+/g, "");
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - pad;
}

function defaultFilename(mimeType?: string): string {
  if (!mimeType) return "ai-output";
  const sub = mimeType.split("/")[1]?.split(";")[0]?.trim().toLowerCase();
  const ext = sub === "jpeg" ? "jpg" : sub === "svg+xml" ? "svg" : sub === "mpeg" ? "mp3" : sub;
  return ext ? `ai-output.${ext}` : "ai-output";
}

function isGeneratedFileLike(v: unknown): v is GeneratedFileLike {
  if (!v || typeof v !== "object") return false;
  if (v instanceof Uint8Array || v instanceof ArrayBuffer) return false;
  return "base64" in v || "uint8Array" in v || "mediaType" in v || "mimeType" in v;
}

async function saveViaMediaEndpoint(
  cfg: ResolvedConfig,
  payload: { url?: string; data?: string },
  options: PersistOptions,
): Promise<PersistedMedia> {
  const body: Record<string, unknown> = {
    ...payload,
    ...(options.filename !== undefined ? { filename: options.filename } : {}),
    ...(options.visibility !== undefined ? { visibility: options.visibility } : {}),
    ...(options.signExpiresIn !== undefined ? { sign_expires_in: options.signExpiresIn } : {}),
    ...(options.expiresIn !== undefined ? { expires_in: options.expiresIn } : {}),
    ...(options.folder !== undefined ? { folder: options.folder } : {}),
    ...(options.collectionId !== undefined ? { collection_id: options.collectionId } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
    ...(options.describe ? { describe: true } : {}),
    ...(options.dedupe ? { dedupe: true } : {}),
    ...(options.socialReady ? { social_ready: true } : {}),
    ...(options.transcribe ? { transcribe: true } : {}),
    ...(options.normalize ? { normalize: true } : {}),
  };

  const res = await pvRequest<{ data: Record<string, unknown> }>(cfg, {
    method: "POST",
    path: "/v1/media",
    json: body,
    headers: options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined,
    signal: options.signal,
  });
  return normalizePersisted(res.data);
}

async function uploadLargeBinary(
  cfg: ResolvedConfig,
  bytes: Uint8Array,
  mimeType: string,
  options: PersistOptions,
): Promise<PersistedMedia> {
  const filename = options.filename ?? defaultFilename(mimeType);
  const lowerMime = mimeType.toLowerCase();

  if (lowerMime.startsWith("audio/") || lowerMime.startsWith("video/")) {
    const isAudio = lowerMime.startsWith("audio/");
    const headers: Record<string, string> = {
      "Content-Type": mimeType,
      "X-PixelVault-Filename": filename,
    };
    if (options.visibility) headers["X-PixelVault-Visibility"] = options.visibility;
    if (options.signExpiresIn !== undefined) headers["X-PixelVault-Sign-Expires-In"] = String(options.signExpiresIn);
    if (options.expiresIn !== undefined) headers["X-PixelVault-Expires-In"] = String(options.expiresIn);
    if (options.folder) headers["X-PixelVault-Folder"] = options.folder;
    if (options.collectionId) headers["X-PixelVault-Collection"] = options.collectionId;
    if (options.metadata !== undefined) headers["X-PixelVault-Metadata"] = JSON.stringify(options.metadata);
    if (isAudio && options.transcribe) headers["X-PixelVault-Enrich"] = "true";
    if (!isAudio && options.socialReady) headers["X-PixelVault-Social-Ready"] = "true";
    if (!isAudio && options.normalize) headers["X-PixelVault-Normalize"] = "true";
    if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;

    const res = await pvRequest<{ data: Record<string, unknown> }>(cfg, {
      method: "POST",
      path: isAudio ? "/v1/audio" : "/v1/videos",
      body: bytes,
      headers,
      signal: options.signal,
    });
    return normalizePersisted(res.data);
  }

  const form = new FormData();
  form.set("file", new Blob([bytes as unknown as BlobPart], { type: mimeType }), filename);
  if (options.folder) form.set("folder", options.folder);
  if (options.visibility) form.set("visibility", options.visibility);
  if (options.signExpiresIn !== undefined) form.set("sign_expires_in", String(options.signExpiresIn));
  if (options.expiresIn !== undefined) form.set("expires_in", String(options.expiresIn));
  if (options.metadata !== undefined) form.set("metadata", JSON.stringify(options.metadata));
  if (options.describe) form.set("describe", "true");
  if (options.dedupe) form.set("dedupe", "true");

  const res = await pvRequest<{ data: Record<string, unknown> }>(cfg, {
    method: "POST",
    path: "/v1/images",
    form,
    headers: options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined,
    signal: options.signal,
  });
  return normalizePersisted(res.data);
}

/**
 * Persist an AI-generated URL, `data:` URI, `GeneratedFile`, or raw bytes to PixelVault.
 *
 * Designed for expiring OpenAI / Replicate / FAL links and Vercel AI SDK `generateImage()` outputs:
 * URLs and payloads `<= 10 MB` use `POST /v1/media`, while larger binary payloads automatically route
 * to `/v1/images`, `/v1/video`, or `/v1/audio`.
 */
export async function persistFile(
  input: PersistInput,
  options: PersistOptions = {},
): Promise<PersistedMedia> {
  const cfg = resolveConfig(options);

  if (typeof input === "string") {
    const trimmed = input.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      return saveViaMediaEndpoint(cfg, { url: trimmed }, options);
    }
    if (/^data:/i.test(trimmed)) {
      return saveViaMediaEndpoint(cfg, { data: trimmed }, options);
    }
    if (trimmed.length > 0) {
      return saveViaMediaEndpoint(cfg, { data: trimmed }, options);
    }
    throw new PixelVaultAiError("persistFile received an empty string input.", {
      code: "invalid_input",
      status: 400,
      retryable: false,
    });
  }

  let bytes: Uint8Array | undefined;
  let base64: string | undefined;
  let mimeType = options.mediaType;

  if (input instanceof Uint8Array) {
    bytes = input;
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else if (isGeneratedFileLike(input)) {
    mimeType = mimeType ?? input.mediaType ?? input.mimeType;
    if (input.uint8Array instanceof Uint8Array) {
      bytes = input.uint8Array;
    }
    if (typeof input.base64 === "string" && input.base64.length > 0) {
      base64 = input.base64;
    }
  } else {
    throw new PixelVaultAiError("persistFile received an unsupported input type.", {
      code: "invalid_input",
      status: 400,
      retryable: false,
    });
  }

  if (bytes) {
    if (bytes.byteLength <= MEDIA_JSON_MAX_BYTES) {
      const encoded = base64 ?? encodeBase64(bytes);
      const dataUrl = mimeType ? `data:${mimeType};base64,${encoded}` : encoded;
      return saveViaMediaEndpoint(
        cfg,
        { data: dataUrl },
        { ...options, filename: options.filename ?? defaultFilename(mimeType) },
      );
    }
    return uploadLargeBinary(cfg, bytes, mimeType ?? "application/octet-stream", options);
  }

  if (base64) {
    if (/^https?:\/\//i.test(base64)) {
      return saveViaMediaEndpoint(cfg, { url: base64 }, options);
    }
    if (estimateBase64Bytes(base64) <= MEDIA_JSON_MAX_BYTES) {
      const dataUrl = /^data:/i.test(base64)
        ? base64
        : mimeType
          ? `data:${mimeType};base64,${base64}`
          : base64;
      return saveViaMediaEndpoint(
        cfg,
        { data: dataUrl },
        { ...options, filename: options.filename ?? defaultFilename(mimeType) },
      );
    }
    throw new PixelVaultAiError(
      "Base64-only input exceeds the 10 MB /v1/media limit; pass uint8Array for larger files.",
      { code: "file_too_large", status: 413, retryable: false },
    );
  }

  throw new PixelVaultAiError("persistFile received a GeneratedFile with neither uint8Array nor base64.", {
    code: "invalid_input",
    status: 400,
    retryable: false,
  });
}

/**
 * Persist multiple AI outputs in order.
 *
 * When `options.idempotencyKey` is set, each item automatically receives `${idempotencyKey}-${index}`
 * so parallel writes never collide on the same idempotency key.
 */
export async function persistFiles(
  inputs: readonly PersistInput[],
  options: PersistOptions = {},
): Promise<PersistedMedia[]> {
  return Promise.all(
    inputs.map((item, idx) =>
      persistFile(item, {
        ...options,
        idempotencyKey: options.idempotencyKey ? `${options.idempotencyKey}-${idx}` : undefined,
      }),
    ),
  );
}
