import { describe, expect, it } from "vitest";
import { MEDIA_JSON_MAX_BYTES, PixelVaultAiError, persistFile, persistFiles } from "./index.js";

function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetchImpl, calls };
}

describe("persistFile & persistFiles", () => {
  it("persists an expiring remote URL via POST /v1/media and prefers brandedUrl", async () => {
    const { fetchImpl, calls } = mockFetch(() =>
      new Response(
        JSON.stringify({
          data: {
            id: "img_123",
            kind: "image",
            url: "https://img.pixelvault.dev/proj_1/img_123.webp",
            branded_url: "https://cdn.acme.ai/img_123.webp",
            mime_type: "image/webp",
            size: 12345,
            width: 1024,
            height: 1024,
            replayed: false,
          },
        }),
        { status: 201 },
      ),
    );

    const saved = await persistFile("https://replicate.delivery/xezq/abc/out.webp", {
      apiKey: "pv_live_test",
      fetch: fetchImpl,
      folder: "org_42",
      metadata: { predictionId: "pred_9" },
      idempotencyKey: "rep-pred_9",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.pixelvault.dev/v1/media");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer pv_live_test");
    expect(headers["Idempotency-Key"]).toBe("rep-pred_9");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      url: "https://replicate.delivery/xezq/abc/out.webp",
      folder: "org_42",
      metadata: { predictionId: "pred_9" },
    });

    expect(saved.id).toBe("img_123");
    expect(saved.url).toBe("https://img.pixelvault.dev/proj_1/img_123.webp");
    expect(saved.brandedUrl).toBe("https://cdn.acme.ai/img_123.webp");
    expect(saved.preferredUrl).toBe("https://cdn.acme.ai/img_123.webp");
  });

  it("persists an AI SDK GeneratedFile <= 10 MB via POST /v1/media as a data URI", async () => {
    const { fetchImpl, calls } = mockFetch(() =>
      new Response(
        JSON.stringify({
          data: {
            id: "img_gen1",
            kind: "image",
            url: "https://img.pixelvault.dev/proj_1/img_gen1.png",
            mime_type: "image/png",
            size: 4,
          },
        }),
        { status: 201 },
      ),
    );

    const saved = await persistFile(
      {
        uint8Array: new Uint8Array([137, 80, 78, 71]),
        base64: "iVBORw==",
        mediaType: "image/png",
      },
      { apiKey: "pv_live_test", fetch: fetchImpl, dedupe: true },
    );

    expect(calls[0].url).toBe("https://api.pixelvault.dev/v1/media");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      data: "data:image/png;base64,iVBORw==",
      filename: "ai-output.png",
      dedupe: true,
    });
    expect(saved.preferredUrl).toBe("https://img.pixelvault.dev/proj_1/img_gen1.png");
  });

  it("routes > 10 MB binary outputs directly to /v1/images, /v1/audio, and /v1/videos", async () => {
    const bigBytes = new Uint8Array(MEDIA_JSON_MAX_BYTES + 1);
    const { fetchImpl, calls } = mockFetch((url) => {
      const id = url.endsWith("/audio") ? "aud_big" : url.endsWith("/videos") ? "vid_big" : "img_big";
      const kind = url.endsWith("/audio") ? "audio" : url.endsWith("/videos") ? "video" : "image";
      return new Response(
        JSON.stringify({ data: { id, kind, url: `https://img.pixelvault.dev/p/${id}` } }),
        { status: 201 },
      );
    });

    const img = await persistFile(
      { uint8Array: bigBytes, mediaType: "image/png" },
      { apiKey: "pv_live_test", fetch: fetchImpl, folder: "big" },
    );
    const aud = await persistFile(bigBytes, {
      apiKey: "pv_live_test",
      fetch: fetchImpl,
      mediaType: "audio/mpeg",
      transcribe: true,
    });
    const vid = await persistFile(bigBytes, {
      apiKey: "pv_live_test",
      fetch: fetchImpl,
      mediaType: "video/mp4",
      socialReady: true,
    });

    expect(calls[0].url).toBe("https://api.pixelvault.dev/v1/images");
    expect(calls[0].init.body).toBeInstanceOf(FormData);
    expect(img.id).toBe("img_big");

    expect(calls[1].url).toBe("https://api.pixelvault.dev/v1/audio");
    expect((calls[1].init.headers as Record<string, string>)["X-PixelVault-Enrich"]).toBe("true");
    expect(aud.kind).toBe("audio");

    expect(calls[2].url).toBe("https://api.pixelvault.dev/v1/videos");
    expect((calls[2].init.headers as Record<string, string>)["X-PixelVault-Social-Ready"]).toBe("true");
    expect(vid.kind).toBe("video");
  });

  it("assigns indexed idempotency keys in persistFiles", async () => {
    const { fetchImpl, calls } = mockFetch((_url, init) => {
      const key = (init.headers as Record<string, string>)["Idempotency-Key"];
      return new Response(
        JSON.stringify({ data: { id: `img_${key}`, kind: "image", url: `https://img.pixelvault.dev/p/${key}.png` } }),
        { status: 201 },
      );
    });

    const saved = await persistFiles(
      ["https://example.com/a.png", "https://example.com/b.png"],
      { apiKey: "pv_live_test", fetch: fetchImpl, idempotencyKey: "batch-1" },
    );

    expect(calls).toHaveLength(2);
    expect((calls[0].init.headers as Record<string, string>)["Idempotency-Key"]).toBe("batch-1-0");
    expect((calls[1].init.headers as Record<string, string>)["Idempotency-Key"]).toBe("batch-1-1");
    expect(saved.map((s) => s.id)).toEqual(["img_batch-1-0", "img_batch-1-1"]);
  });

  it("throws PixelVaultAiError with code, status, and retryable flag on API failures", async () => {
    const { fetchImpl } = mockFetch(() =>
      new Response(
        JSON.stringify({ error: { code: "storage_limit_reached", message: "Storage cap reached." } }),
        { status: 402 },
      ),
    );

    const err = await persistFile("https://example.com/a.png", {
      apiKey: "pv_live_test",
      fetch: fetchImpl,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(PixelVaultAiError);
    expect(err.code).toBe("storage_limit_reached");
    expect(err.status).toBe(402);
    expect(err.retryable).toBe(false);
  });
});
