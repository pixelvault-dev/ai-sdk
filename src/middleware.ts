import type { PersistedMedia } from "./client.js";
import { persistFiles, type PersistOptions } from "./persist.js";

/** JSON-serializable metadata stored under `providerMetadata.pixelvault` by `withPixelVault`. */
export interface PixelVaultImageMetadataEntry {
  [key: string]: string | number | boolean | null;
  id: string;
  url: string | null;
  brandedUrl: string | null;
  preferredUrl: string | null;
  mimeType: string;
  size: number | null;
  width: number | null;
  height: number | null;
  replayed: boolean;
}

export interface PixelVaultProviderMetadata {
  [key: string]: PixelVaultImageMetadataEntry[] | string | undefined;
  images: PixelVaultImageMetadataEntry[];
  error?: string;
}

/** Structural `ImageModel` contract compatible with AI SDK v5 (`v2`), v6 (`v3`), and v7 (`v4`). */
export interface ImageModelLike {
  readonly specificationVersion: string;
  readonly provider: string;
  readonly modelId: string;
  readonly maxImagesPerCall?: number | undefined | ((options: { modelId: string }) => number | undefined | PromiseLike<number | undefined>);
  doGenerate(options: any): PromiseLike<{
    images: Array<string> | Array<Uint8Array>;
    warnings: Array<any>;
    providerMetadata?: Record<string, any>;
    response: any;
    [key: string]: any;
  }>;
}

export interface WithPixelVaultOptions extends PersistOptions {
  /** Called after all generated images in a call are persisted to PixelVault. */
  onPersist?: (saved: PersistedMedia[]) => void | Promise<void>;
  /**
   * When `true`, errors persisting to PixelVault do not fail `generateImage()`:
   * instead `onError` is invoked and `providerMetadata.pixelvault.error` is set.
   * Defaults to `false`.
   */
  bestEffort?: boolean;
  /** Optional error hook used when `bestEffort: true` catches a persistence failure. */
  onError?: (err: unknown) => void;
}

function toMetadataEntry(item: PersistedMedia): PixelVaultImageMetadataEntry {
  return {
    id: item.id,
    url: item.url,
    brandedUrl: item.brandedUrl,
    preferredUrl: item.preferredUrl,
    mimeType: item.mimeType,
    size: item.size,
    width: item.width,
    height: item.height,
    replayed: item.replayed,
  };
}

/**
 * Wrap any Vercel AI SDK `ImageModel` (`openai.image(...)`, `replicate.image(...)`, etc.)
 * so every `generateImage()` call automatically persists outputs to PixelVault and attaches
 * permanent CDN URLs under `result.providerMetadata.pixelvault.images`.
 */
export function withPixelVault<T extends ImageModelLike>(
  model: T,
  options: WithPixelVaultOptions = {},
): T {
  const { onPersist, bestEffort = false, onError, ...persistOpts } = options;

  return {
    ...model,
    async doGenerate(callOptions: any) {
      const result = await model.doGenerate(callOptions);
      if (!result.images || result.images.length === 0) {
        return result;
      }

      const mergedMetadata = {
        provider: model.provider,
        modelId: model.modelId,
        ...persistOpts.metadata,
      };

      try {
        const saved = await persistFiles(result.images, {
          ...persistOpts,
          metadata: mergedMetadata,
          signal: persistOpts.signal ?? callOptions?.abortSignal,
        });

        if (onPersist) {
          await onPersist(saved);
        }

        const pvMeta: PixelVaultProviderMetadata = {
          images: saved.map(toMetadataEntry),
        };

        return {
          ...result,
          providerMetadata: {
            ...result.providerMetadata,
            pixelvault: pvMeta,
          },
        };
      } catch (err) {
        if (!bestEffort) throw err;
        onError?.(err);
        const message = err instanceof Error ? err.message : "Failed to persist generated images";
        return {
          ...result,
          warnings: [
            ...(result.warnings ?? []),
            { type: "other", message: `PixelVault persistence failed: ${message}` },
          ],
          providerMetadata: {
            ...result.providerMetadata,
            pixelvault: {
              images: [],
            } satisfies PixelVaultProviderMetadata,
          },
        };
      }
    },
  } as T;
}
