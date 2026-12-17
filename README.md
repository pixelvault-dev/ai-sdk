# @pixelvault-dev/ai-sdk

Official [Vercel AI SDK](https://ai-sdk.dev) adapter for [PixelVault](https://pixelvault.dev). It stores files through PixelVault's [image hosting API](https://pixelvault.dev/image-hosting-api/).

- **`persistFile()` / `persistFiles()`** — turn expiring OpenAI, Replicate, or FAL URLs, `data:` URIs, or AI SDK `GeneratedFile` objects into permanent, zero-egress CDN URLs in one call.
- **`withPixelVault()`** — wrap any AI SDK `ImageModel` so `generateImage()` automatically persists outputs to PixelVault and attaches permanent URLs under `providerMetadata.pixelvault`.
- **`pixelvaultTools()`** — curated AI SDK `tool()` set (`saveMedia`, `generateImage`, `editImage`, `transformImage`, `describeImage`, `searchMedia`, `transcribeMedia`) with server-locked multi-tenant `folder`, `visibility`, `metadata`, `expiresIn`, and `allowedModels` guardrails.

## Install

```bash
npm install @pixelvault-dev/ai-sdk
```

Set `PIXELVAULT_API_KEY` in your environment (or pass `apiKey` explicitly).

## Usage

### 1. Persist any AI output

```ts
import { generateImage } from "ai";
import { openai } from "@ai-sdk/openai";
import { persistFile } from "@pixelvault-dev/ai-sdk";

const { image } = await generateImage({
  model: openai.image("gpt-image-1"),
  prompt: "Minimalist SaaS analytics icon on a dark background",
});

const saved = await persistFile(image, {
  folder: `org_${orgId}`,
  visibility: "public",
  dedupe: true,
});

console.log(saved.preferredUrl); // https://img.pixelvault.dev/proj_.../img_....png
```

### 2. Wrap an AI SDK image model

```ts
import { generateImage } from "ai";
import { openai } from "@ai-sdk/openai";
import { withPixelVault } from "@pixelvault-dev/ai-sdk";

const { image, providerMetadata } = await generateImage({
  model: withPixelVault(openai.image("gpt-image-1"), {
    folder: `tenant_${orgId}`,
    dedupe: true,
  }),
  prompt: "Minimalist SaaS dashboard illustration",
});

console.log(providerMetadata?.pixelvault);
```

### 3. Give an AI agent media tools

```ts
import { streamText } from "ai";
import { openai } from "@ai-sdk/openai";
import { pixelvaultTools } from "@pixelvault-dev/ai-sdk";

const result = streamText({
  model: openai("gpt-4o"),
  tools: pixelvaultTools({
    include: ["saveMedia", "generateImage", "editImage", "transformImage", "describeImage"],
    folder: `tenant_${orgId}`,
    metadata: { tenantId: orgId },
    expiresIn: 30 * 86400,
    allowedModels: ["flux-1-schnell"],
  }),
  prompt: userMessage,
});
```

Docs: [https://pixelvault.dev/docs/ai-sdk/](https://pixelvault.dev/docs/ai-sdk/)
