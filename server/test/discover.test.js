const test = require("node:test");
const assert = require("node:assert/strict");
const {
  briefSong,
  briefAlbum,
  briefPlaylist,
  mergeExcludeKeys,
  resolveRadioSeeds,
} = require("../mcp/discover");

test("briefSong, briefAlbum, briefPlaylist normalize catalog objects", () => {
  assert.deepEqual(
    briefSong({ _id: "s1", title: "Sunset", artist: { title: "Aria" }, duration: 210, source: "upload" }),
    { id: "s1", title: "Sunset", artist: "Aria", duration: 210, source: "upload" },
  );
  assert.deepEqual(
    briefSong({ _id: "yt:abc", title: "Clip", channel: "AriaVEVO", duration: 0, source: "youtube" }),
    { id: "yt:abc", title: "Clip", artist: "AriaVEVO", duration: 0, source: "youtube" },
  );
  assert.deepEqual(
    briefAlbum({ _id: "al1", title: "Dawn", artist: { title: "Aria" }, songs: ["1", "2"] }),
    { id: "al1", title: "Dawn", artist: "Aria", songCount: 2 },
  );
  assert.deepEqual(
    briefPlaylist({ _id: "pl1", title: "Focus", songs: ["1", "2", "3"] }),
    { id: "pl1", title: "Focus", songCount: 3 },
  );
});

test("mergeExcludeKeys combines explicit keys with nowPlaying song id", () => {
  const keys = mergeExcludeKeys(["s1", "yt:abc", ""], { song: { id: "s2" } });
  assert.deepEqual(keys.sort(), ["s1", "s2", "yt:abc"]);

  const deduped = mergeExcludeKeys(["s1"], { song: { id: "s1" } });
  assert.deepEqual(deduped, ["s1"]);
});

test("resolveRadioSeeds prefers explicit items when provided", async () => {
  const result = await resolveRadioSeeds(
    "u1",
    [{ query: "Vaseegara" }],
    {
      resolve: async (items) => ({ songs: [{ _id: "s1", title: items[0].query }], missing: [] }),
      getDevice: () => {
        throw new Error("should not read device");
      },
      getHistory: () => {
        throw new Error("should not read history");
      },
    },
  );
  assert.equal(result.source, "explicit");
  assert.equal(result.songs.length, 1);
  assert.equal(result.songs[0].title, "Vaseegara");
});

test("resolveRadioSeeds falls back to now_playing when no items are passed", async () => {
  const result = await resolveRadioSeeds("u1", undefined, {
    getDevice: () => ({ nowPlaying: { song: { id: "yt:xyz" } } }),
    resolve: async (items) => ({ songs: [{ _id: items[0].id, title: "Now" }], missing: [] }),
    getHistory: () => {
      throw new Error("should not read history");
    },
  });
  assert.equal(result.source, "now_playing");
  assert.equal(result.songs[0]._id, "yt:xyz");
});

test("resolveRadioSeeds falls back to recent history when no tab is playing", async () => {
  const result = await resolveRadioSeeds("u1", null, {
    getDevice: () => null,
    resolve: async () => ({ songs: [], missing: [] }),
    getHistory: async () => ({ songs: [{ _id: "s9", title: "Recent" }] }),
  });
  assert.equal(result.source, "history");
  assert.equal(result.songs.length, 1);
  assert.equal(result.songs[0]._id, "s9");
});
