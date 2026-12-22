import { useEffect, useState } from "react";
import type { AlbumType } from "../types/album";
import { api } from "./api";

export interface CoverPalette {
  primary: string;
  secondary: string;
  dark: string;
}

export const DEFAULT_PALETTE: CoverPalette = {
  primary: "#2a2a2a",
  secondary: "#1f1f1f",
  dark: "#121212",
};

const paletteCache = new Map<string, CoverPalette>();

function clampChannel(v: number) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function rgbToHex(r: number, g: number, b: number) {
  return (
    "#" +
    [r, g, b]
      .map((c) => clampChannel(c).toString(16).padStart(2, "0"))
      .join("")
  );
}

/** Darkens a hex color by multiplying RGB channels by `factor` (0..1) */
function scaleHex(hex: string, factor: number, fallback: string) {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return fallback;
  const n = parseInt(match[1], 16);
  const r = ((n >> 16) & 255) * factor;
  const g = ((n >> 8) & 255) * factor;
  const b = (n & 255) * factor;
  return rgbToHex(r, g, b);
}

/** Derives a 3-stop palette from an album's server-extracted colors, if any */
export function paletteFromAlbum(
  album: AlbumType | null | undefined,
): CoverPalette | null {
  const real = (album?.colors ?? []).filter(
    (c) => c?.hex && !(c.hex === "#333333" && c.percentage === 0),
  );
  if (!real.length) return null;
  const primary = real[0].hex;
  const secondary = real[1]?.hex ?? scaleHex(primary, 0.72, DEFAULT_PALETTE.secondary);
  const dark = real[2]?.hex ?? scaleHex(primary, 0.35, DEFAULT_PALETTE.dark);
  return { primary, secondary, dark };
}

/**
 * Fallback client-side dominant color extraction for uploaded cover images
 * that don't have server-extracted `album.colors` yet.
 */
function extractImagePalette(url: string): Promise<CoverPalette | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const size = 24;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        if (!ctx) return resolve(null);
        ctx.drawImage(img, 0, 0, size, size);
        const { data } = ctx.getImageData(0, 0, size, size);

        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let weightSum = 0;

        for (let i = 0; i < data.length; i += 4) {
          const a = data[i + 3];
          if (a < 128) continue;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const max = Math.max(r, g, b);
          const min = Math.min(r, g, b);
          const brightness = (r + g + b) / 3;
          // Skip near-black and near-white pixels; favor saturated accents
          if (brightness < 24 || brightness > 235) continue;
          const weight = 1 + (max - min) / 64;
          rSum += r * weight;
          gSum += g * weight;
          bSum += b * weight;
          weightSum += weight;
        }

        if (weightSum === 0) return resolve(null);
        const r = rSum / weightSum;
        const g = gSum / weightSum;
        const b = bSum / weightSum;
        const primary = rgbToHex(r, g, b);
        resolve({
          primary,
          secondary: rgbToHex(r * 0.68, g * 0.68, b * 0.68),
          dark: rgbToHex(r * 0.3, g * 0.3, b * 0.3),
        });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

export function buildCoverGradients(palette: CoverPalette) {
  const { primary, secondary, dark } = palette;
  return {
    palette,
    panelBackground: `radial-gradient(circle at 22% 14%, ${primary}88 0%, transparent 56%), linear-gradient(180deg, ${secondary}cc 0%, ${dark}ee 48%, #090909 100%)`,
    barBackground: `linear-gradient(90deg, ${primary}a8 0%, ${secondary}99 24%, ${dark}e6 52%, #141414 100%)`,
    borderColor: `${primary}44`,
  };
}

/**
 * Resolves a cover-art color palette and CSS gradients for the active track —
 * works for both YouTube videos (via cached server thumbnail extraction) and
 * uploaded songs (via album.colors or canvas fallback).
 */
export function useCoverGradient({
  isYouTube,
  youtubeId,
  album,
}: {
  isYouTube: boolean;
  youtubeId?: string;
  album?: AlbumType | null;
}) {
  const albumPalette = !isYouTube ? paletteFromAlbum(album) : null;
  const cacheKey = isYouTube
    ? youtubeId
      ? `yt:${youtubeId}`
      : null
    : album?.photoUrl
      ? `img:${album.photoUrl}`
      : null;

  const [fetched, setFetched] = useState<{ key: string; palette: CoverPalette } | null>(null);

  useEffect(() => {
    if (albumPalette || !cacheKey) return;
    if (paletteCache.has(cacheKey)) return;

    let cancelled = false;
    const load = async () => {
      let next: CoverPalette | null = null;
      if (isYouTube && youtubeId) {
        try {
          next = await api<CoverPalette>(`/youtube/colors/${encodeURIComponent(youtubeId)}`);
        } catch {
          next = null;
        }
      } else if (album?.photoUrl) {
        next = await extractImagePalette(album.photoUrl);
      }
      if (cancelled || !next) return;
      paletteCache.set(cacheKey, next);
      setFetched({ key: cacheKey, palette: next });
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [albumPalette, cacheKey, isYouTube, youtubeId, album?.photoUrl]);

  const activePalette: CoverPalette =
    albumPalette ??
    (cacheKey ? paletteCache.get(cacheKey) : undefined) ??
    (cacheKey && fetched?.key === cacheKey ? fetched.palette : undefined) ??
    DEFAULT_PALETTE;

  return buildCoverGradients(activePalette);
}
