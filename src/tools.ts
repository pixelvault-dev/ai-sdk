import { tool } from "ai";
import { z } from "zod";
import {
  GENERATE_TIMEOUT_MS,
  normalizePersisted,
  PixelVaultAiError,
  pvRequest,
  resolveConfig,
  type PixelVaultClientOptions,
  type ResolvedConfig,
} from "./client.js";
import { persistFile } from "./persist.js";
import { buildTransformUrl } from "./transform.js";

/** Tool names available from `pixelvaultTools()`. */
export type PixelVaultToolName =
  | "saveMedia"
  | "generateImage"
  | "editImage"
  | "transformImage"
  | "describeImage"
  | "searchMedia"
  | "transcribeMedia";

/** Default tools enabled when `options.include` is omitted. */
export const DEFAULT_TOOLS: readonly PixelVaultToolName[] = [
  "saveMedia",
  "generateImage",
  "editImage",
  "transformImage",
  "describeImage",
];

export interface PixelVaultToolsOptions extends PixelVaultClientOptions {
  /** Subset of tools to expose to the model. Defaults to `DEFAULT_TOOLS`. */
  include?: readonly PixelVaultToolName[];
  /** Server-locked folder for every write tool (the model cannot override this). */
  folder?: string;
  /** Server-locked visibility (`public` or `private`) for every write tool. */
  visibility?: "public" | "private";
  /** Server-locked signed URL lifetime (60–2592000s) for `private` assets. */
  signExpiresIn?: number;
  /** Server-locked TTL in seconds (60–2592000) applied to newly created assets. */
  expiresIn?: number;
  /** Server-locked metadata merged into every write and enforced as a filter in `searchMedia`. */
  metadata?: Record<string, unknown>;
  /** Restrict `generateImage` to specific model ids (e.g. `["flux-1-schnell"]`). */
  allowedModels?: readonly string[];
  /** Restrict `editImage` to `"fast"` and/or `"quality"`. */
  allowedEditModels?: readonly ("fast" | "quality")[];
}

export type ToolFailure = {
  ok: false;
  error: {
    code: string;
    status: number;
    message: string;
    retryable: boolean;
    retryAfter?: number;
  };
};

async function safeExecute<T>(fn: () => Promise<T>): Promise<(T & { ok: true }) | ToolFailure> {
  try {
    const data = await fn();
    return { ok: true, ...data };
  } catch (err) {
    if (err instanceof PixelVaultAiError) {
      return {
        ok: false,
        error: {
          code: err.code,
          status: err.status,
          message: err.message,
          retryable: err.retryable,
          ...(err.retryAfter !== undefined ? { retryAfter: err.retryAfter } : {}),
        },
      };
    }
    return {
      ok: false,
      error: {
        code: "unexpected_error",
        status: 500,
        message: err instanceof Error ? err.message : "Unknown error",
        retryable: false,
      },
    };
  }
}

function summarizeAsset(raw: Record<string, unknown>) {
  const n = normalizePersisted(raw);
  return {
    id: n.id,
    kind: n.kind,
    url: n.preferredUrl,
    cdnUrl: n.url,
    brandedUrl: n.brandedUrl,
    mimeType: n.mimeType,
    size: n.size,
    width: n.width,
    height: n.height,
    posterUrl: n.posterUrl,
    expiresAt: n.expiresAt,
    replayed: n.replayed,
  };
}

async function pollImageDescription(
  cfg: ResolvedConfig,
  id: string,
  timeoutMs = 30_000,
): Promise<Record<string, unknown> | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await pvRequest<{ data: Record<string, unknown> }>(cfg, {
      method: "GET",
      path: `/v1/images/${encodeURIComponent(id)}`,
    });
    const desc = res.data.description as Record<string, unknown> | null | undefined;
    if (!desc || desc.status !== "pending" || Date.now() >= deadline) {
      return desc ?? null;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function pollEnrichment(
  cfg: ResolvedConfig,
  kind: "audio" | "video",
  id: string,
  timeoutMs = 45_000,
): Promise<Record<string, unknown>> {
  const path = kind === "audio" ? `/v1/audio/${encodeURIComponent(id)}` : `/v1/videos/${encodeURIComponent(id)}`;
  const field = kind === "audio" ? "enrichment" : "enrichment";
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await pvRequest<{ data: Record<string, unknown> }>(cfg, { method: "GET", path });
    const job = (res.data[field] ?? res.data) as Record<string, unknown>;
    const status = job?.status;
    if (status === "complete" || status === "failed" || Date.now() >= deadline) {
      return res.data;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/**
 * Create a curated set of Vercel AI SDK `tool()` definitions backed by PixelVault.
 *
 * Server-side guardrails (`folder`, `visibility`, `expiresIn`, `metadata`, `allowedModels`)
 * are closed over and cannot be overridden by the LLM. API errors return structured
 * `{ ok: false, error }` payloads instead of throwing so streaming agent runs stay intact.
 */
export function pixelvaultTools(options: PixelVaultToolsOptions = {}) {
  const selected = new Set<PixelVaultToolName>(options.include ?? DEFAULT_TOOLS);
  const getCfg = () => resolveConfig(options);

  const clientOpts: PixelVaultClientOptions = {
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
  };

  const allTools = {
    saveMedia: tool({
      description:
        "Persist an expiring remote media URL (image, PDF, MP4 video, or audio) to PixelVault and return a permanent CDN URL.",
      inputSchema: z.object({
        url: z.string().url().describe("Public https URL of the media file to persist."),
        filename: z.string().optional().describe("Optional filename override."),
        describe: z.boolean().optional().describe("Images: generate AI alt text, caption, OCR, and tags."),
        dedupe: z.boolean().optional().describe("Images: reuse an existing asset if identical bytes exist."),
        socialReady: z.boolean().optional().describe("Video: also generate a social-ready H.264/AAC copy."),
        transcribe: z.boolean().optional().describe("Audio: start speech-to-text transcription."),
        normalize: z.boolean().optional().describe("Video: normalize MP4 container for universal playback."),
        idempotencyKey: z.string().optional().describe("Optional key to make retries return the same asset."),
      }),
      execute: async (input) =>
        safeExecute(async () => {
          const saved = await persistFile(input.url, {
            ...clientOpts,
            filename: input.filename,
            describe: input.describe,
            dedupe: input.dedupe,
            socialReady: input.socialReady,
            transcribe: input.transcribe,
            normalize: input.normalize,
            idempotencyKey: input.idempotencyKey,
            folder: options.folder,
            visibility: options.visibility,
            signExpiresIn: options.signExpiresIn,
            expiresIn: options.expiresIn,
            metadata: options.metadata,
          });
          return {
            asset: {
              id: saved.id,
              kind: saved.kind,
              url: saved.preferredUrl,
              cdnUrl: saved.url,
              brandedUrl: saved.brandedUrl,
              mimeType: saved.mimeType,
              size: saved.size,
              width: saved.width,
              height: saved.height,
              posterUrl: saved.posterUrl,
              expiresAt: saved.expiresAt,
              replayed: saved.replayed,
            },
          };
        }),
    }),

    generateImage: tool({
      description:
        "Generate a new image from a text prompt and host it on PixelVault in a single call, returning its permanent CDN URL.",
      inputSchema: z.object({
        prompt: z.string().min(1).max(2000).describe("Detailed text prompt describing the image to generate."),
        model: z
          .string()
          .optional()
          .describe("Optional model id (e.g. flux-1-schnell, sdxl-base, nano-banana-2.1, gpt-image-2)."),
      }),
      execute: async (input) =>
        safeExecute(async () => {
          if (options.allowedModels && input.model && !options.allowedModels.includes(input.model)) {
            throw new PixelVaultAiError(
              `Model "${input.model}" is not allowed. Allowed models: ${options.allowedModels.join(", ")}.`,
              { code: "model_not_allowed", status: 403, retryable: false },
            );
          }
          const modelToUse = input.model ?? options.allowedModels?.[0];
          const cfg = getCfg();
          const res = await pvRequest<{ data: Record<string, unknown> }>(cfg, {
            method: "POST",
            path: "/v1/images/generate",
            json: {
              prompt: input.prompt,
              ...(modelToUse !== undefined ? { model: modelToUse } : {}),
              ...(options.folder !== undefined ? { folder: options.folder } : {}),
              ...(options.visibility !== undefined ? { visibility: options.visibility } : {}),
              ...(options.signExpiresIn !== undefined ? { sign_expires_in: options.signExpiresIn } : {}),
              ...(options.expiresIn !== undefined ? { expires_in: options.expiresIn } : {}),
              ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
            },
            timeoutMs: Math.max(cfg.timeoutMs, GENERATE_TIMEOUT_MS),
          });
          return {
            asset: summarizeAsset(res.data),
            generation: res.data.generation ?? null,
          };
        }),
    }),

    editImage: tool({
      description:
        "Edit an existing hosted PixelVault image using a natural-language instruction, creating a new hosted image without altering the original.",
      inputSchema: z.object({
        imageId: z.string().min(1).describe("The PixelVault image id (e.g. img_abc123) to edit."),
        prompt: z.string().min(1).max(2000).describe("Instruction describing the edit to apply."),
        model: z.enum(["fast", "quality"]).optional().describe("Edit tier: fast (1 credit) or quality (5 credits, paid plans)."),
      }),
      execute: async (input) =>
        safeExecute(async () => {
          if (options.allowedEditModels && input.model && !options.allowedEditModels.includes(input.model)) {
            throw new PixelVaultAiError(
              `Edit model "${input.model}" is not allowed. Allowed: ${options.allowedEditModels.join(", ")}.`,
              { code: "model_not_allowed", status: 403, retryable: false },
            );
          }
          const modelToUse = input.model ?? options.allowedEditModels?.[0];
          const cfg = getCfg();
          const res = await pvRequest<{ data: Record<string, unknown> }>(cfg, {
            method: "POST",
            path: `/v1/images/${encodeURIComponent(input.imageId)}/edit`,
            json: {
              prompt: input.prompt,
              ...(modelToUse !== undefined ? { model: modelToUse } : {}),
              ...(options.folder !== undefined ? { folder: options.folder } : {}),
              ...(options.visibility !== undefined ? { visibility: options.visibility } : {}),
              ...(options.signExpiresIn !== undefined ? { sign_expires_in: options.signExpiresIn } : {}),
              ...(options.expiresIn !== undefined ? { expires_in: options.expiresIn } : {}),
              ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
            },
            timeoutMs: Math.max(cfg.timeoutMs, GENERATE_TIMEOUT_MS),
          });
          return {
            asset: summarizeAsset(res.data),
            edit: res.data.edit ?? null,
          };
        }),
    }),

    transformImage: tool({
      description:
        "Build a transformed PixelVault CDN URL (resize, crop, WebP/AVIF format conversion, AI background removal, blur, sharpen, text overlay) from a public image URL.",
      inputSchema: z.object({
        url: z.string().url().describe("Public PixelVault image URL to transform."),
        size: z.enum(["s", "m", "l", "social", "square", "portrait"]).optional().describe("Named size preset."),
        width: z.number().int().positive().optional().describe("Target width in pixels (snapped to CDN steps)."),
        height: z.number().int().positive().optional().describe("Target height in pixels (snapped to CDN steps)."),
        fit: z.enum(["scale-down", "contain", "cover", "crop", "pad"]).optional(),
        format: z.enum(["auto", "webp", "avif", "jpg", "jpeg", "png"]).optional(),
        quality: z.union([z.literal("auto"), z.number()]).optional(),
        gravity: z.enum(["auto", "face", "left", "right", "top", "bottom"]).optional(),
        segment: z.enum(["foreground"]).optional().describe("Set to foreground for AI background removal."),
        background: z.string().optional().describe("Background fill color (hex or CSS color name)."),
        blur: z.number().min(0).max(250).optional(),
        sharpen: z.number().min(0).max(10).optional(),
        rotate: z.number().optional(),
        flip: z.enum(["h", "v", "hv"]).optional(),
        text: z.string().max(120).optional().describe("Optional text overlay."),
      }),
      execute: async (input) =>
        safeExecute(async () => {
          const { url, ...opts } = input;
          return { url: buildTransformUrl(url, opts) };
        }),
    }),

    describeImage: tool({
      description:
        "Analyze a hosted PixelVault image to extract alt text, a caption, OCR text, and topic tags.",
      inputSchema: z.object({
        imageId: z.string().min(1).describe("The PixelVault image id (e.g. img_abc123)."),
        wait: z.boolean().optional().describe("Wait up to 30s for the description to complete. Default true."),
      }),
      execute: async (input) =>
        safeExecute(async () => {
          const cfg = getCfg();
          const res = await pvRequest<{ data: Record<string, unknown> }>(cfg, {
            method: "POST",
            path: `/v1/images/${encodeURIComponent(input.imageId)}/describe`,
          });
          let description = (res.data.description ?? null) as Record<string, unknown> | null;
          if (input.wait !== false && description?.status === "pending") {
            description = await pollImageDescription(cfg, input.imageId);
          }
          return {
            id: input.imageId,
            description,
            ...(res.data.describe_skipped ? { skipped: res.data.describe_skipped } : {}),
          };
        }),
    }),

    searchMedia: tool({
      description:
        "Search or list hosted PixelVault images by AI description, caption, OCR text, or filename.",
      inputSchema: z.object({
        query: z.string().optional().describe("Full-text search query over AI descriptions, OCR text, and filenames."),
        page: z.number().int().min(1).optional(),
        perPage: z.number().int().min(1).max(50).optional(),
      }),
      execute: async (input) =>
        safeExecute(async () => {
          const cfg = getCfg();
          const res = await pvRequest<{ data?: Record<string, unknown>[]; meta?: Record<string, unknown> }>(cfg, {
            method: "GET",
            path: "/v1/images",
            query: {
              q: input.query?.trim() || undefined,
              page: input.page,
              per_page: input.perPage,
              metadata:
                options.metadata && Object.keys(options.metadata).length > 0
                  ? JSON.stringify(options.metadata)
                  : undefined,
            },
          });
          return {
            items: (res.data ?? []).map(summarizeAsset),
            meta: res.meta ?? null,
          };
        }),
    }),

    transcribeMedia: tool({
      description:
        "Start speech-to-text transcription (plus video storyboard for MP4) on a hosted audio or video asset.",
      inputSchema: z.object({
        kind: z.enum(["audio", "video"]).describe("Whether the asset is audio or video."),
        id: z.string().min(1).describe("The hosted audio or video id."),
        wait: z.boolean().optional().describe("Wait up to 45s for transcription to complete. Default false."),
      }),
      execute: async (input) =>
        safeExecute(async () => {
          const cfg = getCfg();
          const basePath = input.kind === "audio" ? "/v1/audio" : "/v1/videos";
          const res = await pvRequest<{ data: Record<string, unknown> }>(cfg, {
            method: "POST",
            path: `${basePath}/${encodeURIComponent(input.id)}/enrich`,
          });
          if (input.wait) {
            const done = await pollEnrichment(cfg, input.kind, input.id);
            return { asset: done };
          }
          return { asset: res.data };
        }),
    }),
  };

  const out: Partial<typeof allTools> = {};
  for (const name of selected) {
    if (name in allTools) {
      (out as Record<string, unknown>)[name] = allTools[name];
    }
  }
  return out;
}
