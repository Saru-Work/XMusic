// Summarizes a listener's Play history into a taste profile (top songs,
// top artists/channels, frequently skipped tracks, and listening patterns)
// so ChatGPT can make taste-aware recommendations.

const Play = require("../models/Play");
const { getSongs, YOUTUBE_PREFIX } = require("./library");

const MAX_PLAYS = 5000;
const SKIP_SECONDS = 30;
const DEFAULT_DAYS = 30;
const DEFAULT_LIMIT = 10;

const TIME_BUCKETS = [
  { name: "late_night", start: 0, end: 5 },
  { name: "morning", start: 6, end: 11 },
  { name: "afternoon", start: 12, end: 17 },
  { name: "evening", start: 18, end: 23 },
];

/** "Artist - Topic", "ArtistVEVO" -> "Artist" */
function normalizeArtistName(name) {
  return String(name || "")
    .replace(/ - Topic$/i, "")
    .replace(/VEVO$/i, "")
    .trim();
}

function timeBucketForHour(hour) {
  const match = TIME_BUCKETS.find((b) => hour >= b.start && hour <= b.end);
  return match ? match.name : "late_night";
}

function isQuickSkip(play) {
  return Boolean(play.skipped && !play.completed && (Number(play.seconds) || 0) < SKIP_SECONDS);
}

function resolvePlayMeta(play, songsById) {
  const libSong = play.song && songsById.get(String(play.song));
  if (libSong) {
    const artistName =
      (libSong.artist && typeof libSong.artist === "object" ? libSong.artist.title : null) ||
      libSong.channel ||
      null;
    return {
      id: String(libSong._id),
      title: libSong.title,
      artist: artistName,
    };
  }
  const id =
    play.key && String(play.key).startsWith(YOUTUBE_PREFIX)
      ? play.key
      : play.youtubeId
        ? `${YOUTUBE_PREFIX}${play.youtubeId}`
        : String(play.key || play.song || "");
  return {
    id,
    title: play.title || "Unknown track",
    artist: play.channel || null,
  };
}

/**
 * Pure aggregation of Play records into a listener taste profile.
 * `songsById` maps String(songId) -> SongType (from library.getSongs).
 */
function summarizeTaste(plays, { songsById = new Map(), limit = DEFAULT_LIMIT, utcOffsetMinutes = 0 } = {}) {
  const bySong = new Map();
  const byArtist = new Map();
  const timeOfDay = { late_night: 0, morning: 0, afternoon: 0, evening: 0 };

  let totalPlays = 0;
  let completedPlays = 0;
  let skippedPlays = 0;
  let totalSeconds = 0;

  for (const play of plays) {
    totalPlays += 1;
    const seconds = Math.max(0, Number(play.seconds) || 0);
    totalSeconds += seconds;

    const skipped = isQuickSkip(play);
    const completed = Boolean(play.completed);
    if (skipped) skippedPlays += 1;
    if (completed) completedPlays += 1;

    if (play.startedAt) {
      const shifted = new Date(new Date(play.startedAt).getTime() + utcOffsetMinutes * 60000);
      if (!Number.isNaN(shifted.getTime())) {
        timeOfDay[timeBucketForHour(shifted.getUTCHours())] += 1;
      }
    }

    const meta = resolvePlayMeta(play, songsById);
    const songKey = String(play.key || meta.id);
    const songEntry = bySong.get(songKey) ?? {
      id: meta.id,
      title: meta.title,
      artist: meta.artist,
      plays: 0,
      effectivePlays: 0,
      completes: 0,
      skips: 0,
      seconds: 0,
      lastPlayedAt: play.startedAt ? new Date(play.startedAt).getTime() : 0,
    };
    songEntry.plays += 1;
    if (!skipped) songEntry.effectivePlays += 1;
    if (completed) songEntry.completes += 1;
    if (skipped) songEntry.skips += 1;
    songEntry.seconds += seconds;
    const playedMs = play.startedAt ? new Date(play.startedAt).getTime() : 0;
    if (playedMs > songEntry.lastPlayedAt) songEntry.lastPlayedAt = playedMs;
    bySong.set(songKey, songEntry);

    const displayArtist = normalizeArtistName(meta.artist);
    if (displayArtist) {
      const artistKey = displayArtist.toLowerCase();
      const artistEntry = byArtist.get(artistKey) ?? {
        name: displayArtist,
        plays: 0,
        effectivePlays: 0,
        completes: 0,
        skips: 0,
        seconds: 0,
      };
      artistEntry.plays += 1;
      if (!skipped) artistEntry.effectivePlays += 1;
      if (completed) artistEntry.completes += 1;
      if (skipped) artistEntry.skips += 1;
      artistEntry.seconds += seconds;
      byArtist.set(artistKey, artistEntry);
    }
  }

  const topSongs = [...bySong.values()]
    .filter((s) => s.effectivePlays > 0)
    .sort((a, b) => b.effectivePlays - a.effectivePlays || b.seconds - a.seconds || b.lastPlayedAt - a.lastPlayedAt)
    .slice(0, limit)
    .map(({ id, title, artist, plays: count, completes, seconds }) => ({
      id,
      title,
      artist,
      plays: count,
      completes,
      minutes: Math.round(seconds / 60),
    }));

  const topArtists = [...byArtist.values()]
    .filter((a) => a.effectivePlays > 0)
    .sort((a, b) => b.effectivePlays - a.effectivePlays || b.seconds - a.seconds)
    .slice(0, limit)
    .map(({ name, plays: count, completes, seconds }) => ({
      name,
      plays: count,
      completes,
      minutes: Math.round(seconds / 60),
    }));

  const frequentlySkipped = [...bySong.values()]
    .filter((s) => s.skips >= 2 && s.skips > s.completes)
    .sort((a, b) => b.skips - a.skips || b.lastPlayedAt - a.lastPlayedAt)
    .slice(0, limit)
    .map(({ id, title, artist, skips, plays: count }) => ({
      id,
      title,
      artist,
      skips,
      plays: count,
    }));

  const peakEntry = Object.entries(timeOfDay).sort((a, b) => b[1] - a[1])[0];
  const peakTimeOfDay = totalPlays > 0 && peakEntry && peakEntry[1] > 0 ? peakEntry[0] : null;

  return {
    summary: {
      totalPlays,
      completedPlays,
      skippedPlays,
      completionRate: totalPlays > 0 ? Math.round((completedPlays / totalPlays) * 100) : 0,
      totalMinutes: Math.round(totalSeconds / 60),
      peakTimeOfDay,
      timeOfDay,
    },
    topSongs,
    topArtists,
    frequentlySkipped,
  };
}

/**
 * Loads the listener's recent Play records and builds their taste profile.
 */
async function getTasteProfile(userId, { days = DEFAULT_DAYS, limit = DEFAULT_LIMIT, utcOffsetMinutes = 0 } = {}) {
  const clampedDays = Math.min(Math.max(Math.round(Number(days) || DEFAULT_DAYS), 1), 365);
  const clampedLimit = Math.min(Math.max(Math.round(Number(limit) || DEFAULT_LIMIT), 1), 25);
  const since = new Date(Date.now() - clampedDays * 24 * 60 * 60 * 1000);

  const plays = await Play.find({ user: userId, startedAt: { $gte: since } })
    .sort({ startedAt: -1 })
    .limit(MAX_PLAYS)
    .lean();

  const songsById = await getSongs(plays.map((p) => p.song).filter(Boolean));
  const profile = summarizeTaste(plays, {
    songsById,
    limit: clampedLimit,
    utcOffsetMinutes: Number(utcOffsetMinutes) || 0,
  });

  return {
    days: clampedDays,
    ...profile,
  };
}

module.exports = {
  summarizeTaste,
  getTasteProfile,
  normalizeArtistName,
  isQuickSkip,
};
