import { generateImage, type ImageModel } from "ai";
import { describe, expect, it } from "vitest";
import { withPixelVault, type PersistedMedia } from "./index.js";

// Minimal PNG bytes (magic header) for mock ImageModel output.
const MOCK_PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function createMockImageModel(): Extract<ImageModel, { specificationVersion: "v3" }> {
  return {
    specificationVersion: "v3",
    provider: "openai.image",
    modelId: "gpt-image-1",
    maxImagesPerCall: 4,
    async doGenerate() {
      return {
        images: [MOCK_PNG],
        warnings: [],
        response: {
          timestamp: new Date("2026-12-06T00:00:00Z"),
          modelId: "gpt-image-1",
          headers: undefined,
        },
      };
    },
  };
}

describe("withPixelVault", () => {
  it("persists generateImage() outputs and attaches providerMetadata.pixelvault", async () => {
    const persistedCalls: PersistedMedia[][] = [];
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];

    const mockFetch: typeof fetch = async (input, init = {}) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init.body)),
      });
      return new Response(
        JSON.stringify({
          data: {
            id: "img_pv1",
            kind: "image",
            url: "https://img.pixelvault.dev/proj_1/img_pv1.png",
            branded_url: "https://cdn.myapp.com/img_pv1.png",
            mime_type: "image/png",
            size: 8,
            width: 1024,
            height: 1024,
          },
        }),
        { status: 201 },
      );
    };

    const wrapped = withPixelVault(createMockImageModel(), {
      apiKey: "pv_live_test",
      fetch: mockFetch,
      folder: "tenant_acme",
      dedupe: true,
      metadata: { tenantId: "acme" },
      onPersist: (saved) => {
        persistedCalls.push(saved);
      },
    });

    const result = await generateImage({
      model: wrapped,
      prompt: "Flat vector cloud vault icon",
    });

    expect(result.image.uint8Array).toEqual(MOCK_PNG);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://api.pixelvault.dev/v1/media");
    expect(requests[0].body.folder).toBe("tenant_acme");
    expect(requests[0].body.dedupe).toBe(true);
    expect(requests[0].body.metadata).toEqual({
      provider: "openai.image",
      modelId: "gpt-image-1",
      tenantId: "acme",
    });

    expect(persistedCalls).toHaveLength(1);
    expect(persistedCalls[0][0].preferredUrl).toBe("https://cdn.myapp.com/img_pv1.png");
    expect((result.providerMetadata as Record<string, any>).pixelvault).toEqual({
      images: [
        {
          id: "img_pv1",
          url: "https://img.pixelvault.dev/proj_1/img_pv1.png",
          brandedUrl: "https://cdn.myapp.com/img_pv1.png",
          preferredUrl: "https://cdn.myapp.com/img_pv1.png",
          mimeType: "image/png",
          size: 8,
          width: 1024,
          height: 1024,
          replayed: false,
        },
      ],
    });
  });

  it("degrades gracefully when bestEffort: true and persistence fails", async () => {
    const errors: unknown[] = [];
    const failingFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { code: "storage_limit_reached", message: "Storage full" } }), {
        status: 402,
      });

    const wrapped = withPixelVault(createMockImageModel(), {
      apiKey: "pv_live_test",
      fetch: failingFetch,
      bestEffort: true,
      onError: (err) => errors.push(err),
    });

    const result = await generateImage({
      model: wrapped,
      prompt: "Fallback test",
    });

    expect(result.image.uint8Array).toEqual(MOCK_PNG);
    expect(errors).toHaveLength(1);
    expect((result.providerMetadata as Record<string, any>).pixelvault).toEqual({
      images: [],
    });
    expect(result.warnings).toEqual([
      { type: "other", message: "PixelVault persistence failed: Storage full" },
    ]);
  });
});
