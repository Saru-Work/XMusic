const test = require("node:test");
const assert = require("node:assert/strict");
const { DEFAULT_PALETTE, pickPaletteFromSwatches } = require("../media");

test("pickPaletteFromSwatches selects Vibrant, DarkVibrant, and DarkMuted when present", () => {
  const result = pickPaletteFromSwatches({
    Vibrant: { hex: "#e63946" },
    DarkVibrant: { hex: "#6d1b25" },
    DarkMuted: { hex: "#2b191d" },
    Muted: { hex: "#8d5b63" },
  });
  assert.deepEqual(result, {
    primary: "#e63946",
    secondary: "#6d1b25",
    dark: "#2b191d",
  });
});

test("pickPaletteFromSwatches falls back gracefully when swatches are missing", () => {
  const partial = pickPaletteFromSwatches({
    Muted: { hex: "#4a6fa5" },
  });
  assert.deepEqual(partial, {
    primary: "#4a6fa5",
    secondary: "#4a6fa5",
    dark: DEFAULT_PALETTE.dark,
  });

  assert.deepEqual(pickPaletteFromSwatches(null), DEFAULT_PALETTE);
  assert.deepEqual(pickPaletteFromSwatches({}), DEFAULT_PALETTE);
});
