const test = require("node:test");
const assert = require("node:assert/strict");
const { QueueError, findInQueue, targetIndex, describeQueue, queueData } = require("../mcp/queue");

const song = (id, title, artist, autoplay = false) => ({ id, title, artist, duration: 200, source: "upload", autoplay });
const queue = {
  index: 1,
  songs: [
    song("a", "Hello", "Adele"),
    song("b", "Blinding Lights", "The Weeknd"),
    song("c", "Save Your Tears", "The Weeknd"),
    song("d", "Hello", "Lionel Richie"),
    song("e", "Easy On Me", "Adele"),
    song("f", "Starboy", "The Weeknd", true),
  ],
};

test("finds songs by position, id and words", () => {
  assert.equal(findInQueue(queue, { position: 3 }), 2);
  assert.equal(findInQueue(queue, { id: "e" }), 4);
  assert.equal(findInQueue(queue, { query: "save your" }), 2);
  assert.equal(findInQueue(queue, { query: "easy adele" }), 4);
  assert.equal(findInQueue(queue, { query: "Blinding Lights - The Weeknd" }), 1);
});

test("several matches: the only upcoming one wins, otherwise it asks", () => {
  // "Hello" by Adele was already played; Lionel Richie's is still to come
  assert.equal(findInQueue(queue, { query: "hello" }), 3);
  assert.throws(() => findInQueue(queue, { query: "weeknd" }), (err) => {
    assert.ok(err instanceof QueueError);
    assert.match(err.message, /matches 3 songs/);
    assert.match(err.message, /3\. "Save Your Tears"/);
    return true;
  });
});

test("bad references are explained", () => {
  assert.throws(() => findInQueue(queue, { position: 9 }), /no song 9.*6 songs/);
  assert.throws(() => findInQueue(queue, { id: "zz" }), /isn't in the queue/);
  assert.throws(() => findInQueue(queue, { query: "zulu" }), /Nothing in the queue matches/);
});

test("target positions: next, last (before autoplay) and numbers", () => {
  // Song e (index 4) to play next -> right after the current song (index 1)
  assert.equal(targetIndex(queue, 4, "next"), 2);
  // An earlier song: removing it shifts the current song up
  assert.equal(targetIndex(queue, 0, "next"), 1);
  // Last of the listener's songs is e (index 4); autoplay f stays after it
  assert.equal(targetIndex(queue, 2, "last"), 4);
  assert.equal(targetIndex(queue, 5, "last"), 5);
  assert.equal(targetIndex(queue, 4, 1), 0);
  assert.equal(targetIndex(queue, 0, 99), 5);
});

test("describes the queue with positions", () => {
  const text = describeQueue(queue);
  assert.match(text, /1 song already played/);
  assert.match(text, /Now playing: 2\. "Blinding Lights" by The Weeknd/);
  assert.match(text, /6\. "Starboy" by The Weeknd \(autoplay\)/);
  assert.equal(describeQueue({ songs: [], index: -1 }), "The queue is empty.");
  assert.match(describeQueue({ ...queue, index: 5 }), /Nothing comes after it/);
  assert.match(describeQueue(queue, { max: 2 }), /and 2 more/);
  const data = queueData(queue);
  assert.equal(data.currentPosition, 2);
  assert.deepEqual(data.songs[1], { position: 2, id: "b", title: "Blinding Lights", artist: "The Weeknd", duration: 200, playing: true });
  assert.equal(data.songs[5].autoplay, true);
});
