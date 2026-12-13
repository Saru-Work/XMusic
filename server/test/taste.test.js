const test = require("node:test");
const assert = require("node:assert/strict");
const { summarizeTaste, normalizeArtistName, isQuickSkip } = require("../mcp/taste");

const play = (overrides = {}) => ({
  key: "yt:abc12345678",
  youtubeId: "abc12345678",
  title: "Track One",
  channel: "Artist One",
  seconds: 180,
  completed: true,
  skipped: false,
  startedAt: new Date("2026-12-01T20:00:00Z"),
  ...overrides,
});

test("summarizeTaste handles empty play history", () => {
  const result = summarizeTaste([]);
  assert.deepEqual(result.summary, {
    totalPlays: 0,
    completedPlays: 0,
    skippedPlays: 0,
    completionRate: 0,
    totalMinutes: 0,
    peakTimeOfDay: null,
    timeOfDay: { late_night: 0, morning: 0, afternoon: 0, evening: 0 },
  });
  assert.deepEqual(result.topSongs, []);
  assert.deepEqual(result.topArtists, []);
  assert.deepEqual(result.frequentlySkipped, []);
});

test("quick skips under 30s do not boost topSongs and appear in frequentlySkipped", () => {
  const plays = [
    play({ key: "s1", youtubeId: undefined, title: "Favorite", channel: "A", seconds: 200, completed: true }),
    play({ key: "s1", youtubeId: undefined, title: "Favorite", channel: "A", seconds: 190, completed: true }),
    play({ key: "s2", youtubeId: undefined, title: "Skipped Song", channel: "B", seconds: 8, completed: false, skipped: true }),
    play({ key: "s2", youtubeId: undefined, title: "Skipped Song", channel: "B", seconds: 12, completed: false, skipped: true }),
  ];

  const result = summarizeTaste(plays);
  assert.equal(result.summary.totalPlays, 4);
  assert.equal(result.summary.completedPlays, 2);
  assert.equal(result.summary.skippedPlays, 2);
  assert.equal(result.summary.completionRate, 50);

  assert.deepEqual(result.topSongs.map((s) => s.title), ["Favorite"]);
  assert.deepEqual(result.frequentlySkipped.map((s) => ({ title: s.title, skips: s.skips })), [
    { title: "Skipped Song", skips: 2 },
  ]);
});

test("merges Topic and VEVO channel variants under one artist", () => {
  assert.equal(normalizeArtistName("Daft Punk - Topic"), "Daft Punk");
  assert.equal(normalizeArtistName("TheWeekndVEVO"), "TheWeeknd");

  const plays = [
    play({ key: "yt:1", title: "One More Time", channel: "Daft Punk - Topic", seconds: 300 }),
    play({ key: "yt:2", title: "Get Lucky", channel: "Daft Punk", seconds: 240 }),
  ];
  const result = summarizeTaste(plays);
  assert.equal(result.topArtists.length, 1);
  assert.equal(result.topArtists[0].plays, 2);
  assert.equal(result.topArtists[0].minutes, 9);
});

test("resolves library song metadata from songsById", () => {
  const songsById = new Map([
    ["song123", { _id: "song123", title: "Catalog Track", artist: { title: "Indie Artist" } }],
  ]);
  const plays = [
    play({ key: "song123", song: "song123", youtubeId: undefined, title: "Old Title", channel: undefined }),
  ];
  const result = summarizeTaste(plays, { songsById });
  assert.equal(result.topSongs[0].id, "song123");
  assert.equal(result.topSongs[0].title, "Catalog Track");
  assert.equal(result.topSongs[0].artist, "Indie Artist");
});

test("buckets listening time by time of day with utcOffsetMinutes", () => {
  // 20:00 UTC + 330 min (+05:30) = 01:30 next day -> late_night
  const plays = [
    play({ startedAt: new Date("2026-12-01T20:00:00Z") }),
    play({ startedAt: new Date("2026-12-01T21:00:00Z") }),
    play({ startedAt: new Date("2026-12-01T04:00:00Z") }), // +05:30 = 09:30 -> morning
  ];
  const result = summarizeTaste(plays, { utcOffsetMinutes: 330 });
  assert.equal(result.summary.peakTimeOfDay, "late_night");
  assert.deepEqual(result.summary.timeOfDay, {
    late_night: 2,
    morning: 1,
    afternoon: 0,
    evening: 0,
  });
});

test("isQuickSkip only flags incomplete skipped plays under 30 seconds", () => {
  assert.equal(isQuickSkip({ skipped: true, completed: false, seconds: 29 }), true);
  assert.equal(isQuickSkip({ skipped: true, completed: false, seconds: 30 }), false);
  assert.equal(isQuickSkip({ skipped: true, completed: true, seconds: 10 }), false);
  assert.equal(isQuickSkip({ skipped: false, completed: false, seconds: 5 }), false);
});
