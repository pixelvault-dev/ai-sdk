import { describe, expect, it } from "vitest";
import { DEFAULT_TOOLS, pixelvaultTools } from "./index.js";

function toolOpts() {
  return { toolCallId: "tc_1", messages: [] } as any;
}

describe("pixelvaultTools", () => {
  it("exposes DEFAULT_TOOLS when include is omitted and all 7 tools when requested", () => {
    const defaults = pixelvaultTools({ apiKey: "pv_live_test" });
    expect(Object.keys(defaults)).toEqual([...DEFAULT_TOOLS]);

    const all = pixelvaultTools({
      apiKey: "pv_live_test",
      include: ["saveMedia", "generateImage", "editImage", "transformImage", "describeImage", "searchMedia", "transcribeMedia"],
    });
    expect(Object.keys(all)).toHaveLength(7);
    expect(all.generateImage?.inputSchema).toBeDefined();
  });

  it("enforces server-locked folder, visibility, metadata, and allowedModels guardrails", async () => {
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init = {}) => {
      calls.push({
        url: String(input),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(
        JSON.stringify({
          data: {
            id: "img_ai1",
            kind: "image",
            url: "https://img.pixelvault.dev/proj_1/img_ai1.png",
            mime_type: "image/png",
            size: 5000,
            generation: { model: "flux-1-schnell", credits_charged: 1, credits_remaining: 9 },
          },
        }),
        { status: 201 },
      );
    };

    const tools = pixelvaultTools({
      apiKey: "pv_live_test",
      fetch: mockFetch,
      include: ["generateImage", "searchMedia"],
      folder: "tenant_42",
      visibility: "private",
      expiresIn: 86400,
      metadata: { tenantId: "tenant_42" },
      allowedModels: ["flux-1-schnell"],
    });

    // Disallowed model rejected before network call.
    const blocked = (await tools.generateImage!.execute!(
      { prompt: "a cat", model: "gpt-image-2" },
      toolOpts(),
    )) as any;
    expect(blocked.ok).toBe(false);
    expect(blocked.error.code).toBe("model_not_allowed");
    expect(calls).toHaveLength(0);

    // Allowed default model applies locked tenant options.
    const ok = (await tools.generateImage!.execute!({ prompt: "a cat" }, toolOpts())) as any;
    expect(ok.ok).toBe(true);
    expect(ok.asset.id).toBe("img_ai1");
    expect(calls[0].body).toEqual({
      prompt: "a cat",
      model: "flux-1-schnell",
      folder: "tenant_42",
      visibility: "private",
      expires_in: 86400,
      metadata: { tenantId: "tenant_42" },
    });

    // searchMedia includes locked tenant metadata filter.
    await tools.searchMedia!.execute!({ query: "cat", perPage: 5 }, toolOpts());
    const searchUrl = new URL(calls[1].url);
    expect(searchUrl.searchParams.get("q")).toBe("cat");
    expect(searchUrl.searchParams.get("per_page")).toBe("5");
    expect(JSON.parse(searchUrl.searchParams.get("metadata")!)).toEqual({ tenantId: "tenant_42" });
  });

  it("transformImage builds snapped CDN URLs locally with zero network calls", async () => {
    const tools = pixelvaultTools({
      apiKey: "pv_live_test",
      fetch: async () => {
        throw new Error("should not call fetch");
      },
    });

    const res = (await tools.transformImage!.execute!(
      {
        url: "https://img.pixelvault.dev/proj_1/img_1.png",
        width: 750,
        format: "webp",
        quality: 80,
        segment: "foreground",
        background: "#08090c",
      },
      toolOpts(),
    )) as any;

    expect(res.ok).toBe(true);
    const out = new URL(res.url);
    expect(out.searchParams.get("w")).toBe("800"); // snapped from 750 -> 800
    expect(out.searchParams.get("fmt")).toBe("webp");
    expect(out.searchParams.get("q")).toBe("75"); // nearest of 60,75,85
    expect(out.searchParams.get("segment")).toBe("foreground");
    expect(out.searchParams.get("background")).toBe("#08090c");
  });

  it("returns structured { ok: false, error } without throwing on API 402", async () => {
    const tools = pixelvaultTools({
      apiKey: "pv_live_test",
      fetch: async () =>
        new Response(
          JSON.stringify({ error: { code: "storage_limit_reached", message: "Storage quota full." } }),
          { status: 402 },
        ),
    });

    const res = (await tools.saveMedia!.execute!(
      { url: "https://oaidalleapiprodscus.blob.core.windows.net/test.png" },
      toolOpts(),
    )) as any;

    expect(res).toEqual({
      ok: false,
      error: {
        code: "storage_limit_reached",
        status: 402,
        message: "Storage quota full.",
        retryable: false,
      },
    });
  });
});
