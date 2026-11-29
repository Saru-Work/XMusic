const express = require("express");
const { radioSongs } = require("../radio");
const { verifyToken } = require("../utils/jwt.util");

const radio_router = express.Router();

const MAX_SEEDS = 5;
const MAX_EXCLUDE = 500;
const text = (value, max) => (typeof value === "string" && value ? value.slice(0, max) : undefined);

/** Only the fields the radio looks at */
function cleanSeed(seed) {
  if (!seed || typeof seed !== "object" || !text(seed._id, 64)) return null;
  const artist =
    seed.artist && typeof seed.artist === "object"
      ? { _id: text(seed.artist._id, 64), title: text(seed.artist.title, 200) }
      : text(seed.artist, 64) ?? null;
  return {
    _id: seed._id,
    source: seed.source === "youtube" ? "youtube" : "upload",
    youtubeId: text(seed.youtubeId, 11),
    channel: text(seed.channel, 200),
    artist,
  };
}

/** The listener's id when they're logged in; the radio works without it */
function userIdOf(req) {
  try {
    return req.cookies.access_token ? verifyToken(req.cookies.access_token).sub : null;
  } catch {
    return null;
  }
}

// POST /radio  body: { seeds: [song], exclude?: [key] }
//   seeds: the last songs played (oldest first); exclude: song ids or
//   "yt:<videoId>" keys not to suggest (the queue, recent history)
//   -> { songs: [song] }
radio_router.post("/", async (req, res) => {
  const seeds = (Array.isArray(req.body?.seeds) ? req.body.seeds : []).slice(-MAX_SEEDS).map(cleanSeed).filter(Boolean);
  if (!seeds.length) return res.status(400).json({ message: "seeds must list at least one song" });
  const exclude = (Array.isArray(req.body?.exclude) ? req.body.exclude : [])
    .slice(0, MAX_EXCLUDE)
    .filter((key) => typeof key === "string" && key.length <= 64);
  try {
    return res.json({ songs: await radioSongs({ seeds, exclude, userId: userIdOf(req) }) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Server Error!" });
  }
});

module.exports = radio_router;
