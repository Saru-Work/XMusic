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

const populateArtist = { path: "artist", select: "title isActive" };
const playerSongs = (songs) => songs.filter(playable).map(toPlayerSong);

/**
 * The Song documents behind the seeds: library songs by id, YouTube videos by
 * the copy saved when someone liked them or put them in a playlist.
 */
async function seedDocuments(seeds) {
  const ids = seeds.map((s) => String(s._id)).filter((id) => mongoose.isValidObjectId(id));
  const videoIds = seeds.map((s) => s.youtubeId).filter(Boolean);
  return Song.find({
    $or: [{ _id: { $in: ids } }, { source: "youtube", youtubeId: { $in: videoIds }, artist: { $exists: false } }],
  });
}

/** Other songs by the seeds' artists, and more so from the same album */
async function sameArtist(docs) {
  // `artist` may be populated (a document) or just the id
  const artists = [...new Set(docs.map((d) => d.artist && String(d.artist._id ?? d.artist)).filter(Boolean))];
  if (!artists.length) return [];
  const albums = new Set(docs.map((d) => d.album && String(d.album)).filter(Boolean));
  const songs = await Song.find({ artist: { $in: artists } }).limit(200).populate(populateArtist);
  return songs.filter(playable).map((s) => ({
    song: toPlayerSong(s),
    score: WEIGHTS.sameArtist + (s.album && albums.has(String(s.album)) ? WEIGHTS.sameAlbum : 0),
  }));
}

/** Songs people put in the same playlists as the seeds */
async function samePlaylists(docs) {
  if (!docs.length) return [];
  const playlists = await Playlist.find({ songs: { $in: docs.map((d) => d._id) } })
    .limit(50)
    .populate({ path: "songs", populate: populateArtist });
  return playlists.flatMap((p) => playerSongs(p.songs).map((song) => ({ song, score: WEIGHTS.samePlaylist })));
}

/** Other liked songs of people who liked the seeds */
async function likedTogether(docs) {
  if (!docs.length) return [];
  const users = await User.find({ likedSongs: { $in: docs.map((d) => d._id) } })
    .select("likedSongs")
    .limit(50)
    .populate({ path: "likedSongs", populate: populateArtist });
  return users.flatMap((u) => playerSongs(u.likedSongs).map((song) => ({ song, score: WEIGHTS.likedTogether })));
}

/** Saved YouTube videos from the seeds' channels */
async function sameChannel(seeds) {
  const channels = [...new Set(seeds.map((s) => s.channel).filter(Boolean))];
  if (!channels.length) return [];
  const songs = await Song.find({ source: "youtube", channel: { $in: channels }, artist: { $exists: false } }).limit(100);
  return songs.map((s) => ({ song: toPlayerSong(s), score: WEIGHTS.sameChannel }));
}

/**
 * Songs the listener played (and didn't skip) soon after playing a seed
 * before: their own sense of what goes together.
 */
async function playedAfter(userId, seeds) {
  if (!userId) return [];
  const seedPlays = await Play.find({ user: userId, key: { $in: seeds.map(keyOf) } })
    .sort({ startedAt: -1 })
    .limit(20)
    .select("startedAt");
  if (!seedPlays.length) return [];
  const after = await Play.find({
    user: userId,
    skipped: { $ne: true },
    $or: seedPlays.map((p) => ({
      startedAt: { $gt: p.startedAt, $lte: new Date(p.startedAt.getTime() + TOGETHER_MS) },
    })),
  })
    .limit(200)
    .populate({ path: "song", populate: populateArtist });
  return after.flatMap((play) => {
    if (play.song) return playable(play.song) ? [{ song: toPlayerSong(play.song), score: WEIGHTS.playedAfter }] : [];
    if (!play.youtubeId) return [];
    const song = youtubeToPlayerSong({
      videoId: play.youtubeId,
      title: play.title,
      channel: play.channel,
      duration: play.duration,
    });
    return [{ song, score: WEIGHTS.playedAfter }];
  });
}

/**
 * Last resort: official YouTube uploads by the artist the seeds are mostly
 * by. One search (100 quota units, then cached for a week).
 */
async function fromYouTube(seeds, docs) {
  const names = new Map();
  for (const seed of seeds) {
    const doc = docs.find((d) => String(d._id) === String(seed._id));
    const name = doc?.artist?.title ?? (seed.artist && typeof seed.artist === "object" ? seed.artist.title : null) ?? channelArtist(seed.channel);
    if (name) names.set(name, (names.get(name) ?? 0) + 1);
  }
  const [name] = [...names.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
  if (!name) return [];
  try {
    const query = `${name} songs`;
    const { results } = officialResults(await searchYouTube(query), query);
    return results.map((r) => ({ song: youtubeToPlayerSong(r), score: WEIGHTS.youtube }));
  } catch {
    // No API key or no quota left: the radio is just shorter
    return [];
  }
}

/**
 * seeds: the last few songs played (player shape), most recent last.
 * exclude: keys (song ids, "yt:<videoId>") not to suggest again.
 * -> up to RADIO_SIZE songs in the player's shape
 */
async function radioSongs({ seeds, exclude = [], userId = null }) {
  const docs = await seedDocuments(seeds);
  await Song.populate(docs, populateArtist);
  const groups = await Promise.all([
    sameArtist(docs),
    samePlaylists(docs),
    likedTogether(docs),
    sameChannel(seeds),
    playedAfter(userId, seeds),
  ]);
  const skip = new Set([...exclude, ...seeds.map(keyOf), ...docs.map(keyOf)]);
  let candidates = groups.flat();
  let picked = pickRadio(candidates, { exclude: skip });
  if (picked.length < RADIO_SIZE) {
    candidates = candidates.concat(await fromYouTube(seeds, docs));
    picked = pickRadio(candidates, { exclude: skip });
  }
  return picked;
}

module.exports = { radioSongs, pickRadio, keyOf, channelArtist, WEIGHTS, RADIO_SIZE };
