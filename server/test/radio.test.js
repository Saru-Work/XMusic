const test = require("node:test");
const assert = require("node:assert/strict");
const { pickRadio, keyOf } = require("../radio");

const song = (id, artist, extra = {}) => ({ _id: id, title: id, url: "x", artist, ...extra });
const noRandom = () => 0;

test("scores for the same song add up", () => {
  const picked = pickRadio(
    [
      { song: song("a", "1"), score: 2 },
      { song: song("b", "2"), score: 3 },
      { song: song("a", "1"), score: 2 },
    ],
    { random: noRandom },
  );
  assert.deepEqual(picked.map((s) => s._id), ["a", "b"]);
});

test("excluded songs are left out", () => {
  const picked = pickRadio([{ song: song("a", "1"), score: 5 }, { song: song("b", "2"), score: 1 }], {
    exclude: new Set(["a"]),
    random: noRandom,
  });
  assert.deepEqual(picked.map((s) => s._id), ["b"]);
});

test("no more than three songs by one artist", () => {
  const candidates = ["a", "b", "c", "d"].map((id, i) => ({ song: song(id, "same"), score: 10 - i }));
  candidates.push({ song: song("e", "other"), score: 1 });
  const picked = pickRadio(candidates, { random: noRandom });
  assert.deepEqual(picked.map((s) => s._id), ["a", "b", "c", "e"]);
});

test("YouTube channels count as artists", () => {
  const yt = (id) => song(`yt:${id}`, null, { channel: "Singer - Topic", source: "youtube", youtubeId: id });
  const candidates = ["v1", "v2", "v3", "v4"].map((id) => ({ song: yt(id), score: 1 }));
  assert.equal(pickRadio(candidates, { random: noRandom }).length, 3);
});

test("a saved YouTube video and its search result are the same song", () => {
  const saved = song("651f00000000000000000001", null, { source: "youtube", youtubeId: "abcdefghijk" });
  assert.equal(keyOf(saved), "yt:abcdefghijk");
  assert.equal(keyOf(song("yt:abcdefghijk", null)), "yt:abcdefghijk");
  const picked = pickRadio([{ song: saved, score: 1 }], { exclude: new Set(["yt:abcdefghijk"]) });
  assert.equal(picked.length, 0);
});

test("the limit is respected", () => {
  const candidates = Array.from({ length: 30 }, (_, i) => ({ song: song(`s${i}`, `artist${i}`), score: 1 }));
  assert.equal(pickRadio(candidates, { limit: 10 }).length, 10);
});
