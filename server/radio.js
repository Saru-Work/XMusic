// Song radio: songs like the ones just played, to keep music going when the
// queue runs out. Uses what XMusic already knows (artists and albums, the
// playlists and liked songs people put songs in together, the listener's own
// history) and only searches YouTube when that isn't enough.

const mongoose = require("mongoose");
const Song = require("./models/Song");
const Playlist = require("./models/Playlist");
const User = require("./models/User");
const Play = require("./models/Play");
const { searchYouTube } = require("./youtube");
const { officialResults } = require("./youtubeOfficial");
const { playable, toPlayerSong, youtubeToPlayerSong, YOUTUBE_PREFIX } = require("./mcp/library");

const RADIO_SIZE = 10;
/** At most this many songs by one artist / channel, so the radio isn't one album */
const PER_ARTIST = 3;
/** Played within this long after a seed counts as "played together" */
const TOGETHER_MS = 30 * 60 * 1000;

const WEIGHTS = {
  sameAlbum: 2,
  sameArtist: 3,
  samePlaylist: 2,
  likedTogether: 1,
  playedAfter: 2,
  sameChannel: 2,
  youtube: 1,
};

/** "Artist - Topic", "ArtistVEVO" -> "Artist" */
const channelArtist = (channel) => String(channel || "").replace(/ - Topic$/, "").replace(/VEVO$/, "").trim();

/** One key per song, so a YouTube video saved as a Song and as a search result match */
function keyOf(song) {
  const id = String(song._id);
  if (id.startsWith(YOUTUBE_PREFIX)) return id;
  return song.source === "youtube" && song.youtubeId && !song.artist ? `${YOUTUBE_PREFIX}${song.youtubeId}` : id;
}

/** Whose song it is, for spreading the radio over several artists */
function artistKey(song) {
  const artist = song.artist && typeof song.artist === "object" ? song.artist._id : song.artist;
  return artist ? `artist:${artist}` : `channel:${channelArtist(song.channel).toLowerCase()}`;
}

/**
 * candidates: [{ song (player shape), score }] (a song may appear several
 * times; scores add up). Returns up to `limit` songs, best first, leaving out
 * `exclude` keys and keeping at most PER_ARTIST per artist. `random` adds a
 * little variety between equal scores.
 */
function pickRadio(candidates, { exclude = new Set(), limit = RADIO_SIZE, random = Math.random } = {}) {
  const byKey = new Map();
  for (const { song, score } of candidates) {
    const key = keyOf(song);
    if (exclude.has(key)) continue;
    const entry = byKey.get(key) ?? { song, score: 0, jitter: random() };
    entry.score += score;
    byKey.set(key, entry);
  }
  const perArtist = new Map();
  const picked = [];
  for (const entry of [...byKey.values()].sort((a, b) => b.score + b.jitter - (a.score + a.jitter))) {
    const artist = artistKey(entry.song);
    const count = perArtist.get(artist) ?? 0;
    if (count >= PER_ARTIST) continue;
    perArtist.set(artist, count + 1);
    picked.push(entry.song);
    if (picked.length === limit) break;
  }
  return picked;
}

module.exports = { pickRadio, keyOf, channelArtist, WEIGHTS, RADIO_SIZE };
