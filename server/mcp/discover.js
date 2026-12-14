// Connects ChatGPT to XMusic's song radio engine (`radio.js`) and
// catalog/trending discovery (`suggestion.controller.js` + `youtubeSuggestions`).

const mongoose = require("mongoose");
const Song = require("../models/Song");
const Album = require("../models/Album");
const Playlist = require("../models/Playlist");
const { radioSongs } = require("../radio");
const { youtubeSuggestions } = require("../youtube");
const { pickDevice } = require("../realtime/hub");
const {
  activeArtistIds,
  toPlayerSong,
  youtubeToPlayerSong,
  YOUTUBE_PREFIX,
} = require("./library");
const { resolveItems } = require("./resolve");
const { historySongs } = require("./history");

const DEFAULT_DISCOVER_LIMIT = 8;
const MAX_RADIO_LIMIT = 20;

function briefSong(song) {
  return {
    id: String(song._id),
    title: song.title,
    artist:
      (song.artist && typeof song.artist === "object" ? song.artist.title : null) ??
      song.channel ??
      null,
    duration: song.duration || 0,
    source: song.source || "upload",
  };
}

function briefAlbum(album) {
  return {
    id: String(album._id),
    title: album.title,
    artist: album.artist?.title ?? null,
    songCount: Array.isArray(album.songs) ? album.songs.length : 0,
  };
}

function briefPlaylist(playlist) {
  return {
    id: String(playlist._id),
    title: playlist.title,
    songCount: Array.isArray(playlist.songs) ? playlist.songs.length : 0,
  };
}

/**
 * Combines explicit exclude keys with any currently-queued song ids/youtube keys
 * so radio doesn't repeat what's already lined up.
 */
function mergeExcludeKeys(exclude = [], nowPlaying = null) {
  const keys = new Set(exclude.filter((k) => typeof k === "string" && k.length > 0));
  if (nowPlaying?.song?.id) keys.add(String(nowPlaying.song.id));
  return [...keys];
}

/**
 * Picks seeds for radio:
 * 1) explicit `items` passed by ChatGPT
 * 2) currently playing song in the listener's open XMusic tab
 * 3) most recent non-skipped songs from the last 30 days of listening history
 */
async function resolveRadioSeeds(userId, items, { getDevice = pickDevice, resolve = resolveItems, getHistory = historySongs } = {}) {
  if (Array.isArray(items) && items.length > 0) {
    const { songs, missing } = await resolve(items);
    return { songs, missing, source: "explicit" };
  }

  const device = getDevice(userId);
  if (device?.nowPlaying?.song?.id) {
    const { songs, missing } = await resolve([{ id: device.nowPlaying.song.id }]);
    if (songs.length) return { songs, missing, source: "now_playing" };
  }

  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const { songs } = await getHistory(userId, { since, order: "recent", limit: 3 });
  return { songs, missing: [], source: "history" };
}

/**
 * Generates Song Radio recommendations using XMusic's radio engine (`radio.js`).
 */
async function getRadioRecommendations(userId, { items, exclude = [], limit = 10 } = {}) {
  const clampedLimit = Math.min(Math.max(Math.round(Number(limit) || 10), 1), MAX_RADIO_LIMIT);
  const { songs: seeds, missing, source } = await resolveRadioSeeds(userId, items);
  if (!seeds.length) {
    return { seeds: [], songs: [], missing, source };
  }

  const device = pickDevice(userId);
  const mergedExclude = mergeExcludeKeys(exclude, device?.nowPlaying);
  const recommended = await radioSongs({ seeds, exclude: mergedExclude, userId });

  return {
    source,
    seeds: seeds.map(briefSong),
    songs: recommended.slice(0, clampedLimit).map(briefSong),
    missing,
  };
}

/**
 * Discovers random fresh songs, albums, and playlists from XMusic's catalog,
 * plus optional YouTube trending tracks, albums, and playlists.
 */
async function discoverCatalog(userId, { limit = DEFAULT_DISCOVER_LIMIT, includeYouTube = true } = {}) {
  const clampedLimit = Math.min(Math.max(Math.round(Number(limit) || DEFAULT_DISCOVER_LIMIT), 1), 15);
  const activeArtists = await activeArtistIds();

  const playlistMatch = { "songs.0": { $exists: true } };
  if (userId && mongoose.isValidObjectId(userId)) {
    playlistMatch.user = { $ne: new mongoose.Types.ObjectId(userId) };
  }

  const [songs, albums, playlists] = await Promise.all([
    Song.aggregate([{ $match: { artist: { $in: activeArtists } } }, { $sample: { size: clampedLimit } }]),
    Album.aggregate([{ $match: { artist: { $in: activeArtists } } }, { $sample: { size: clampedLimit } }]),
    Playlist.aggregate([{ $match: playlistMatch }, { $sample: { size: clampedLimit } }]),
  ]);

  await Promise.all([
    Song.populate(songs, { path: "artist", select: "title isActive" }),
    Album.populate(albums, { path: "artist", select: "title" }),
  ]);

  let youtube = null;
  let youtubeNote;
  if (includeYouTube) {
    try {
      const yt = await youtubeSuggestions();
      youtube = {
        tracks: (yt.tracks || []).slice(0, clampedLimit).map((t) => briefSong(youtubeToPlayerSong(t))),
        albums: (yt.albums || []).slice(0, clampedLimit).map((a) => ({
          id: `${YOUTUBE_PREFIX}pl:${a.playlistId}`,
          playlistId: a.playlistId,
          title: a.title,
          channel: a.channel,
        })),
        playlists: (yt.playlists || []).slice(0, clampedLimit).map((p) => ({
          id: `${YOUTUBE_PREFIX}pl:${p.playlistId}`,
          playlistId: p.playlistId,
          title: p.title,
          channel: p.channel,
        })),
        albumGenre: yt.albumGenre,
        playlistGenre: yt.playlistGenre,
      };
    } catch (err) {
      youtubeNote = err.status ? err.message : "YouTube discovery is currently unavailable.";
    }
  }

  return {
    catalog: {
      songs: songs.map((s) => briefSong(toPlayerSong(s))),
      albums: albums.map(briefAlbum),
      playlists: playlists.map(briefPlaylist),
    },
    youtube,
    ...(youtubeNote && { youtubeNote }),
  };
}

module.exports = {
  briefSong,
  briefAlbum,
  briefPlaylist,
  mergeExcludeKeys,
  resolveRadioSeeds,
  getRadioRecommendations,
  discoverCatalog,
};
