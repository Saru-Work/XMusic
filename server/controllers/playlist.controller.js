const mongoose = require("mongoose");
const Playlist = require("../models/Playlist");
const Song = require("../models/Song");
const { fileUrl, removeFile } = require("../media");
const { findOrCreateYouTubeSong } = require("../youtubeSong");
const { checkOrder } = require("../playlistOrder");
const { mapLimited } = require("../mcp/resolve");
const { notifyLibraryChanged } = require("../realtime/hub");

const MAX_NEW_PLAYLIST_SONGS = 500;

/**
 * [{ songId } | { videoId, duration? }] -> saved Song ids, in order and
 * without repeats. YouTube results are stored once as artist-less songs;
 * songs that can't be found or looked up are left out.
 */
async function savedSongIds(items) {
  const list = (Array.isArray(items) ? items : []).slice(0, MAX_NEW_PLAYLIST_SONGS);
  const ids = await mapLimited(list, 5, async (item) => {
    try {
      if (item?.videoId) return (await findOrCreateYouTubeSong(item.videoId, item.duration))._id;
      if (typeof item?.songId === "string" && mongoose.isValidObjectId(item.songId)) {
        return (await Song.exists({ _id: item.songId }))?._id ?? null;
      }
    } catch {
      // e.g. a YouTube video that was deleted
    }
    return null;
  });
  const seen = new Set();
  return ids.filter((id) => id && !seen.has(String(id)) && seen.add(String(id)));
}

// POST /playlist/create  body: { title, songs?: [{ songId } | { videoId, duration? }] }
// -> { playlist, skipped } (skipped: songs that couldn't be saved)
async function create_playlist(req, res) {
  const title = (req.body?.title || "").trim();
  const user = req.user;
  if (!title) {
    return res.status(400).json({ message: "Title is required" });
  }
  try {
    const requested = Array.isArray(req.body?.songs) ? req.body.songs.length : 0;
    const songs = await savedSongIds(req.body?.songs);
    const playlist = await Playlist.create({ title, user: user._id, songs });
    return res.json({ playlist, skipped: Math.max(0, Math.min(requested, MAX_NEW_PLAYLIST_SONGS) - songs.length) });
  } catch (err) {
    return res.status(500).json({ message: "Server Error!" });
  }
}

async function get_playlists(req, res) {
  try {
    const playlists = await Playlist.find({ user: req.user._id });
    return res.json({ playlists });
  } catch (err) {
    return res.status(500).json({ message: "Server Error!" });
  }
}

async function get_playlist(req, res) {
  const { playlistId } = req.params;
  if (!mongoose.isValidObjectId(playlistId)) {
    return res.status(404).json({ message: "Playlist not found!" });
  }
  try {
    const playlist = await Playlist.findById(playlistId).populate({
      path: "songs",
      populate: { path: "artist", select: "title" },
    });
    if (!playlist) {
      return res.status(404).json({ message: "Playlist not found!" });
    }
    return res.json({ playlist });
  } catch (err) {
    return res.status(500).json({ message: "Server Error!" });
  }
}

// Finds a playlist that belongs to the logged-in user, or sends the error response
async function findOwnPlaylist(req, res) {
  const { playlistId } = req.params;
  const playlist = mongoose.isValidObjectId(playlistId)
    ? await Playlist.findById(playlistId)
    : null;
  if (!playlist) {
    res.status(404).json({ message: "Playlist not found!" });
    return null;
  }
  if (!playlist.user.equals(req.user._id)) {
    res.status(403).json({ message: "You can only change your own playlists" });
    return null;
  }
  return playlist;
}

async function edit_playlist(req, res) {
  const title = (req.body?.title || "").trim();
  const description = (req.body?.description || "").trim();
  try {
    const playlist = await findOwnPlaylist(req, res);
    if (!playlist) {
      await removeFile(req.file);
      return;
    }
    if (!title) {
      await removeFile(req.file);
      return res.status(400).json({ message: "Title is required" });
    }
    playlist.title = title;
    playlist.description = description;
    if (req.file) playlist.coverImage = fileUrl(req.file);
    await playlist.save();
    return res.json({ playlist });
  } catch (err) {
    await removeFile(req.file);
    return res.status(500).json({ message: "Server Error!" });
  }
}

async function delete_playlist(req, res) {
  try {
    const playlist = await findOwnPlaylist(req, res);
    if (!playlist) return;
    await playlist.deleteOne();
    return res.json({ message: "Playlist deleted" });
  } catch (err) {
    return res.status(500).json({ message: "Server Error!" });
  }
}

async function add_song_to_playlist(req, res) {
  const { songId } = req.params;
  try {
    const playlist = await findOwnPlaylist(req, res);
    if (!playlist) return;
    const song = mongoose.isValidObjectId(songId)
      ? await Song.findById(songId)
      : null;
    if (!song) {
      return res.status(404).json({ message: "Song not found!" });
    }
    await playlist.updateOne({ $addToSet: { songs: song._id } });
    return res.json({ message: "Song added" });
  } catch (err) {
    return res.status(500).json({ message: "Server Error!" });
  }
}

// Saves a YouTube search result to a playlist (JSON body: { videoId, duration? }).
// The video is stored once as an artist-less Song and reused by every playlist.
async function add_youtube_to_playlist(req, res) {
  try {
    const playlist = await findOwnPlaylist(req, res);
    if (!playlist) return;
    const song = await findOrCreateYouTubeSong(
      req.body?.videoId,
      req.body?.duration,
    );
    await playlist.updateOne({ $addToSet: { songs: song._id } });
    return res.json({ song });
  } catch (err) {
    return res
      .status(err.status || 500)
      .json({ message: err.status ? err.message : "Server Error!" });
  }
}

async function remove_song_from_playlist(req, res) {
  const { songId } = req.params;
  try {
    const playlist = await findOwnPlaylist(req, res);
    if (!playlist) return;
    await playlist.updateOne({ $pull: { songs: songId } });
    return res.json({ message: "Song removed" });
  } catch (err) {
    return res.status(500).json({ message: "Server Error!" });
  }
}

// PUT /playlist/:playlistId/order  body: { songIds } (the playlist's songs
// in their new order) -> { songIds }
async function reorder_playlist(req, res) {
  try {
    const playlist = await findOwnPlaylist(req, res);
    if (!playlist) return;
    // Songs deleted from XMusic aren't shown on the page: they can't be in
    // the new order, and are dropped from the playlist with this save
    const live = await Song.find({ _id: { $in: playlist.songs } }).distinct("_id");
    const liveIds = new Set(live.map(String));
    const songIds = checkOrder(
      playlist.songs.filter((id) => liveIds.has(String(id))),
      req.body?.songIds,
    );
    // Only if nothing changed between reading the playlist and writing it
    const saved = await Playlist.updateOne(
      { _id: playlist._id, songs: playlist.songs },
      { $set: { songs: songIds.map((id) => new mongoose.Types.ObjectId(id)) } },
    );
    if (!saved.matchedCount) {
      return res.status(409).json({ message: "The playlist changed since it was loaded. Reload it and try again." });
    }
    // Other open tabs show the new order
    notifyLibraryChanged(String(req.user._id), { kind: "playlists", playlistId: String(playlist._id) });
    return res.json({ songIds });
  } catch (err) {
    return res
      .status(err.status || 500)
      .json({ message: err.status ? err.message : "Server Error!" });
  }
}

module.exports = {
  reorder_playlist,
  create_playlist,
  get_playlists,
  get_playlist,
  edit_playlist,
  delete_playlist,
  add_song_to_playlist,
  add_youtube_to_playlist,
  remove_song_from_playlist,
};
