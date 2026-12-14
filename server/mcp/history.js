// Songs from the listener's listening history (the Play records the player
// reports), so ChatGPT can turn "what I played this week" into a playlist.

const Play = require("../models/Play");
const { YOUTUBE_PREFIX, getSongs, youtubeToPlayerSong } = require("./library");

/** How many plays are looked at for one request at most */
const MAX_PLAYS = 5000;
/** A play left before this many seconds was a skip, not a listen */
const SKIP_SECONDS = 30;
const ORDERS = ["recent", "most_played"];

/** A problem with the request to report to the model as is */
class HistoryError extends Error {}

/** "2026-12-01", "2026-12-01T18:00:00+05:30" ... -> Date; throws HistoryError */
function parseTime(value, name) {
  const date = new Date(String(value || "").trim());
  if (Number.isNaN(date.getTime())) {
    throw new HistoryError(`\`${name}\` must be a date or ISO date-time, like 2026-12-01 or 2026-12-01T18:00:00Z.`);
  }
  return date;
}

/**
 * The songs the listener played from `since` until `until` (default: now),
 * each once. `order` "recent" puts the last played first; "most_played" the
 * most played first (ties: the more recent). Quick skips don't count unless
 * `includeSkipped`.
 * -> { songs: SongType[], found: distinct songs before `limit`, from, to }
 */
async function historySongs(userId, { since, until, order = "recent", limit = 50, includeSkipped = false }) {
  const from = parseTime(since, "since");
  const to = until ? parseTime(until, "until") : new Date();
  if (from >= to) throw new HistoryError("`since` must be before `until`.");
  if (!ORDERS.includes(order)) throw new HistoryError(`\`order\` must be one of ${ORDERS.join(", ")}.`);

  const plays = await Play.find({ user: userId, startedAt: { $gte: from, $lt: to } })
    .sort({ startedAt: -1 })
    .limit(MAX_PLAYS)
    .lean();

  // One entry per song, newest play first
  const bySong = new Map();
  for (const play of plays) {
    if (!includeSkipped && play.skipped && !play.completed && play.seconds < SKIP_SECONDS) continue;
    const entry = bySong.get(play.key);
    if (entry) entry.count += 1;
    else bySong.set(play.key, { play, count: 1, order: bySong.size });
  }
  const entries = [...bySong.values()];
  if (order === "most_played") entries.sort((a, b) => b.count - a.count || a.order - b.order);

  const library = await getSongs(entries.map((e) => e.play.song).filter(Boolean));
  const songs = [];
  for (const { play } of entries) {
    const song = play.song && library.get(String(play.song));
    if (song) songs.push(song);
    else if (play.key.startsWith(YOUTUBE_PREFIX) && play.youtubeId) {
      songs.push(
        youtubeToPlayerSong({ videoId: play.youtubeId, title: play.title, channel: play.channel, duration: play.duration }),
      );
    }
    // Otherwise the song was deleted or its artist deactivated: left out
  }
  return { songs: songs.slice(0, limit), found: songs.length, from, to };
}

module.exports = { HistoryError, historySongs, MAX_PLAYS };
