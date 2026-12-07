// Finding songs in the listener's play queue for the queue tools. The queue
// comes from the open tab (a snapshot: { songs: [{ id, title, artist, autoplay, ... }], index })
// and songs are picked by position (1 = first), id or a query.

const { YOUTUBE_PREFIX, getSongs, youtubeToPlayerSong } = require("./library");

/** A problem to report to the model as is */
class QueueError extends Error {}

const wordsOf = (text) => String(text || "").toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
const plain = (text) => wordsOf(text).join(" ");

/** "3. "Song" by Artist" */
function line(song, i) {
  return `${i + 1}. "${song.title}"${song.artist ? ` by ${song.artist}` : ""}`;
}

/**
 * The 0-based index of one song in the queue. A query matches when every
 * word of it starts a word of the title or artist; with several matches an
 * exact title wins, then the only one still to come. Throws QueueError.
 */
function findInQueue(queue, item) {
  const songs = queue.songs;
  if (item.position != null) {
    const i = Number(item.position) - 1;
    if (!Number.isInteger(i) || i < 0 || i >= songs.length) {
      throw new QueueError(`There's no song ${item.position} in the queue; it has ${songs.length} songs.`);
    }
    return i;
  }
  if (item.id) {
    const i = songs.findIndex((s) => s.id === String(item.id).trim());
    if (i === -1) throw new QueueError(`The song with id ${item.id} isn't in the queue.`);
    return i;
  }
  const words = wordsOf(item.query);
  if (!words.length) throw new QueueError("Say which song: its position, id or name.");
  let matches = songs
    .map((song, i) => ({ song, i }))
    .filter(({ song }) => {
      const text = wordsOf(`${song.title} ${song.artist || ""}`);
      return words.every((w) => text.some((t) => t.startsWith(w)));
    });
  if (!matches.length) throw new QueueError(`Nothing in the queue matches "${item.query}".`);
  if (matches.length > 1) {
    const exact = matches.filter(({ song }) => plain(song.title) === plain(item.query));
    if (exact.length) matches = exact;
  }
  if (matches.length > 1) {
    const upcoming = matches.filter(({ i }) => i > queue.index);
    if (upcoming.length === 1) matches = upcoming;
  }
  if (matches.length > 1) {
    throw new QueueError(
      `"${item.query}" matches ${matches.length} songs in the queue: ${matches
        .slice(0, 10)
        .map(({ song, i }) => line(song, i))
        .join("; ")}. Say which one by position.`,
    );
  }
  return matches[0].i;
}

/** Index of the last song the listener picked (autoplay songs come after it) */
function lastPicked(queue) {
  for (let i = queue.songs.length - 1; i >= 0; i--) if (!queue.songs[i].autoplay) return i;
  return -1;
}

/**
 * Where a song at `from` must go (0-based, as the tab's moveInQueue takes it)
 * to end up at `to`: a 1-based position, "next" (right after the current
 * song) or "last" (after the listener's songs, before autoplay ones).
 */
function targetIndex(queue, from, to) {
  const last = queue.songs.length - 1;
  // Taking the song out shifts everything after it up by one
  const after = (i) => (from <= i ? i : i + 1);
  if (to === "next") return Math.min(after(Math.max(queue.index, 0)), last);
  if (to === "last") return Math.min(after(Math.max(lastPicked(queue), 0)), last);
  return Math.min(Math.max(Number(to) - 1, 0), last);
}

/** Readable queue for the model: what played, what's on, what's next */
function describeQueue(queue, { max = 25 } = {}) {
  const { songs, index } = queue;
  if (!songs.length) return "The queue is empty.";
  const parts = [];
  if (index > 0) parts.push(`${index} song${index === 1 ? "" : "s"} already played (positions 1-${index}).`);
  if (index >= 0) parts.push(`Now playing: ${line(songs[index], index)}.`);
  const upcoming = songs.slice(index + 1);
  if (!upcoming.length) {
    parts.push("Nothing comes after it.");
  } else {
    const shown = upcoming.slice(0, max).map((song, k) => {
      const i = index + 1 + k;
      return `${line(song, i)}${song.autoplay ? " (autoplay)" : ""}`;
    });
    const more = upcoming.length > max ? `\n…and ${upcoming.length - max} more.` : "";
    parts.push(`Up next:\n${shown.join("\n")}${more}`);
  }
  return parts.join(" ");
}

/** Structured queue for tool output (1-based positions) */
function queueData(queue) {
  return {
    currentPosition: queue.index + 1,
    songs: queue.songs.map((song, i) => ({
      position: i + 1,
      id: song.id,
      title: song.title,
      artist: song.artist,
      duration: song.duration,
      ...(song.autoplay && { autoplay: true }),
      ...(i === queue.index && { playing: true }),
    })),
  };
}

const QUEUE_PARTS = ["all", "played", "upcoming"];

/**
 * The queue's songs to save in a playlist, in queue order: "all", the ones
 * "played" so far (up to and including the current one) or the current and
 * "upcoming" ones. Autoplay songs only with `includeAutoplay`.
 * -> player songs; library songs that are gone are left out.
 */
async function queueSongs(queue, { part = "all", includeAutoplay = false } = {}) {
  if (!QUEUE_PARTS.includes(part)) throw new QueueError(`Pick one of ${QUEUE_PARTS.join(", ")} from the queue.`);
  const current = Math.max(queue.index, 0);
  const picked = queue.songs.filter((song, i) => {
    if (song.autoplay && !includeAutoplay) return false;
    if (part === "played") return i <= current;
    if (part === "upcoming") return i >= current;
    return true;
  });
  const library = await getSongs(picked.map((song) => song.id).filter((id) => !id.startsWith(YOUTUBE_PREFIX)));
  return picked
    .map((song) => {
      if (!song.id.startsWith(YOUTUBE_PREFIX)) return library.get(song.id);
      const videoId = song.id.slice(YOUTUBE_PREFIX.length);
      return youtubeToPlayerSong({ videoId, title: song.title, channel: song.artist, duration: song.duration });
    })
    .filter(Boolean);
}

module.exports = { QueueError, findInQueue, targetIndex, describeQueue, queueData, line, queueSongs, QUEUE_PARTS };
