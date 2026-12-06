/** Discrete width/height whitelist enforced by PixelVault's edge transform pipeline. */
export const ALLOWED_DIMENSIONS = [
  16, 32, 48, 64, 96, 128, 200, 256, 320, 400, 512, 640, 800, 1024, 1200, 1600,
  2000, 2400, 3000, 4000,
] as const;

/** Built-in named size presets supported by PixelVault CDN URLs. */
export const BUILT_IN_PRESETS = {
  s: { width: 256, fit: "scale-down" },
  m: { width: 640, fit: "scale-down" },
  l: { width: 1280, fit: "scale-down" },
  social: { width: 1200, height: 630, fit: "cover" },
  square: { width: 1080, height: 1080, fit: "cover" },
  portrait: { width: 1080, height: 1350, fit: "cover" },
} as const;

export type BuiltInPreset = keyof typeof BUILT_IN_PRESETS;
export type TransformFit = "scale-down" | "contain" | "cover" | "crop" | "pad";
export type TransformFormat = "auto" | "webp" | "avif" | "jpg" | "jpeg" | "png";
export type TransformQuality = "auto" | 60 | 75 | 85 | number;
export type TransformGravity = "auto" | "face" | "left" | "right" | "top" | "bottom" | `${number}x${number}`;
export type TransformFlip = "h" | "v" | "hv";
export type TransformTrim = "border" | "auto";
export type TransformMetadata = "none" | "copyright" | "keep";

export interface TransformOptions {
  size?: BuiltInPreset | (string & {});
  width?: number;
  height?: number;
  fit?: TransformFit;
  format?: TransformFormat;
  quality?: TransformQuality;
  dpr?: number;
  gravity?: TransformGravity;
  zoom?: number;
  segment?: "foreground";
  background?: string;
  blur?: number;
  sharpen?: number;
  rotate?: number;
  flip?: TransformFlip;
  trim?: TransformTrim;
  metadata?: TransformMetadata;
  text?: string;
  textColor?: string;
  textSize?: number;
}

const NON_TRANSFORMABLE_EXT = /\.(svg|pdf|mp4|webm|mov|mp3|wav|ogg|m4a|flac|aac)$/i;
const QUALITY_STEPS = [60, 75, 85] as const;
const DPR_STEPS = [1, 1.5, 2] as const;

function snapDimension(n: number): number | undefined {
  if (!Number.isFinite(n) || n <= 0) return undefined;
  for (const d of ALLOWED_DIMENSIONS) {
    if (n <= d) return d;
  }
  return ALLOWED_DIMENSIONS[ALLOWED_DIMENSIONS.length - 1];
}

function snapNearest(n: number, steps: readonly number[]): number | undefined {
  if (!Number.isFinite(n)) return undefined;
  let best = steps[0];
  let bestDist = Math.abs(n - best);
  for (const s of steps) {
    const dist = Math.abs(n - s);
    if (dist < bestDist) {
      best = s;
      bestDist = dist;
    }
  }
  return best;
}

/**
 * Build a PixelVault CDN transform URL from a public raster image URL.
 *
 * Returns `src` unchanged for signed URLs (`?sig=`), SVGs, PDFs, audio, or video.
 */
export function buildTransformUrl(src: string, options: TransformOptions = {}): string {
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return src;
  }

  if (url.searchParams.has("sig") || NON_TRANSFORMABLE_EXT.test(url.pathname)) {
    return src;
  }

  if (options.size) {
    url.searchParams.set("size", options.size);
    url.searchParams.delete("w");
    url.searchParams.delete("h");
  } else {
    if (options.width !== undefined) {
      const w = snapDimension(options.width);
      if (w !== undefined) url.searchParams.set("w", String(w));
    }
    if (options.height !== undefined) {
      const h = snapDimension(options.height);
      if (h !== undefined) url.searchParams.set("h", String(h));
    }
  }

  if (options.fit) url.searchParams.set("fit", options.fit);
  if (options.format) url.searchParams.set("fmt", options.format);

  if (options.quality === "auto") {
    url.searchParams.set("q", "auto");
  } else if (typeof options.quality === "number") {
    const q = snapNearest(options.quality, QUALITY_STEPS);
    if (q !== undefined) url.searchParams.set("q", String(q));
  }

  if (options.dpr !== undefined) {
    const dpr = snapNearest(options.dpr, DPR_STEPS);
    if (dpr !== undefined && dpr !== 1) url.searchParams.set("dpr", String(dpr));
  }

  if (options.gravity) url.searchParams.set("gravity", options.gravity);
  if (options.zoom !== undefined && Number.isFinite(options.zoom)) {
    url.searchParams.set("zoom", String(Math.max(0, Math.min(1, options.zoom))));
  }
  if (options.segment) url.searchParams.set("segment", options.segment);
  if (options.background) url.searchParams.set("background", options.background);
  if (options.blur !== undefined && Number.isFinite(options.blur)) {
    url.searchParams.set("blur", String(Math.round(Math.max(0, Math.min(250, options.blur)))));
  }
  if (options.sharpen !== undefined && Number.isFinite(options.sharpen)) {
    url.searchParams.set("sharpen", String(Math.max(0, Math.min(10, options.sharpen))));
  }
  if (options.rotate !== undefined && Number.isFinite(options.rotate)) {
    const deg = ((Math.round(options.rotate / 90) * 90) % 360 + 360) % 360;
    if (deg !== 0) url.searchParams.set("rotate", String(deg));
  }
  if (options.flip) url.searchParams.set("flip", options.flip);
  if (options.trim) url.searchParams.set("trim", options.trim);
  if (options.metadata) url.searchParams.set("metadata", options.metadata);

  if (options.text !== undefined) {
    const trimmed = options.text.trim().slice(0, 120);
    if (trimmed) {
      url.searchParams.set("text", trimmed);
      if (options.textColor) url.searchParams.set("text_color", options.textColor);
      if (options.textSize !== undefined && Number.isFinite(options.textSize)) {
        url.searchParams.set(
          "text_size",
          String(Math.round(Math.max(16, Math.min(128, options.textSize)))),
        );
      }
    }
  }

  return url.toString();
}
