// Helpers that replace what Cloudinary used to do for us:
// public URLs, audio duration and image color extraction.
const fs = require("fs/promises");
const path = require("path");
const { Vibrant } = require("node-vibrant/node");
const { UPLOADS_ROOT } = require("./upload");

const DEFAULT_PALETTE = {
  primary: "#2a2a2a",
  secondary: "#1f1f1f",
  dark: "#121212",
};

const YT_COLOR_CACHE_MAX = 500;
const ytColorCache = new Map();

function serverUrl() {
  return process.env.SERVER_URL || `http://localhost:${process.env.PORT || 3000}`;
}

// Public URL for a file that multer saved under uploads/
function fileUrl(file) {
  const relative = path.relative(UPLOADS_ROOT, file.path).split(path.sep).join("/");
  return `${serverUrl()}/uploads/${relative}`;
}

async function getAudioDuration(filePath) {
  const { parseFile } = await import("music-metadata");
  const metadata = await parseFile(filePath, { duration: true });
  return Math.round(metadata.format.duration || 0);
}

/**
 * Selects a harmonious dark-UI palette ({ primary, secondary, dark }) from a
 * node-vibrant swatch map, preferring rich mid/dark tones so white text stays legible.
 */
function pickPaletteFromSwatches(palette) {
  if (!palette || typeof palette !== "object") return { ...DEFAULT_PALETTE };
  const hex = (swatch) => (swatch && typeof swatch.hex === "string" ? swatch.hex : null);

  const primary =
    hex(palette.Vibrant) ||
    hex(palette.DarkVibrant) ||
    hex(palette.Muted) ||
    hex(palette.LightVibrant);

  if (!primary) return { ...DEFAULT_PALETTE };

  const secondary =
    hex(palette.DarkVibrant) ||
    hex(palette.Muted) ||
    hex(palette.DarkMuted) ||
    primary;

  const dark =
    hex(palette.DarkMuted) ||
    hex(palette.DarkVibrant) ||
    DEFAULT_PALETTE.dark;

  return { primary, secondary, dark };
}

/** Extracts { primary, secondary, dark } hex colors from a file path or Buffer */
async function extractPalette(source) {
  try {
    const palette = await Vibrant.from(source).getPalette();
    return pickPaletteFromSwatches(palette);
  } catch (err) {
    console.error("Palette extraction failed:", err.message);
    return { ...DEFAULT_PALETTE };
  }
}

/**
 * Fetches a YouTube video's thumbnail and extracts its cover color palette.
 * Cached in memory so repeated plays of the same video are instant.
 */
async function getYouTubeColors(videoId) {
  if (!videoId) return { ...DEFAULT_PALETTE };
  if (ytColorCache.has(videoId)) return ytColorCache.get(videoId);

  let palette = { ...DEFAULT_PALETTE };
  try {
    const res = await fetch(`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, {
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      palette = await extractPalette(buf);
    }
  } catch (err) {
    console.error("YouTube color fetch failed:", err.message);
  }

  if (ytColorCache.size >= YT_COLOR_CACHE_MAX) {
    const oldestKey = ytColorCache.keys().next().value;
    ytColorCache.delete(oldestKey);
  }
  ytColorCache.set(videoId, palette);
  return palette;
}

// Returns [{ hex, percentage }] sorted by dominance, always at least 3 entries
// (the client reads colors[0] and colors[2]).
async function getImageColors(filePath) {
  let colors = [];
  try {
    const palette = await Vibrant.from(filePath).getPalette();
    const swatches = Object.values(palette).filter(Boolean);
    const total = swatches.reduce((sum, s) => sum + s.population, 0) || 1;
    colors = swatches
      .sort((a, b) => b.population - a.population)
      .map((s) => ({ hex: s.hex, percentage: +((s.population / total) * 100).toFixed(2) }));
  } catch (err) {
    console.error("Color extraction failed:", err.message);
  }
  while (colors.length < 3) colors.push({ hex: "#333333", percentage: 0 });
  return colors;
}

// Remove an uploaded file when the request fails after multer saved it
async function removeFile(file) {
  if (!file) return;
  await fs.unlink(file.path).catch(() => {});
}

module.exports = {
  DEFAULT_PALETTE,
  fileUrl,
  getAudioDuration,
  getImageColors,
  pickPaletteFromSwatches,
  extractPalette,
  getYouTubeColors,
  removeFile,
};
