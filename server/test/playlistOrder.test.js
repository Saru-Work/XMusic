const test = require("node:test");
const assert = require("node:assert/strict");
const { checkOrder, moveItem } = require("../playlistOrder");

test("a new order of the same songs is accepted", () => {
  assert.deepEqual(checkOrder(["a", "b", "c"], ["c", "a", "b"]), ["c", "a", "b"]);
});

test("an order missing a song, with an extra song or a duplicate is refused", () => {
  assert.throws(() => checkOrder(["a", "b", "c"], ["a", "b"]), { status: 409 });
  assert.throws(() => checkOrder(["a", "b"], ["a", "b", "c"]), { status: 409 });
  assert.throws(() => checkOrder(["a", "b"], ["a", "a"]), { status: 409 });
  assert.throws(() => checkOrder(["a", "b"], ["a", "x"]), { status: 409 });
});

test("a malformed order is a bad request", () => {
  assert.throws(() => checkOrder(["a"], "a"), { status: 400 });
  assert.throws(() => checkOrder(["a"], [{ $gt: "" }]), { status: 400 });
});

test("ObjectIds in the playlist compare as strings", () => {
  const id = { toString: () => "abc" };
  assert.deepEqual(checkOrder([id], ["abc"]), ["abc"]);
});

test("moveItem moves one item and clamps the target", () => {
  assert.deepEqual(moveItem(["a", "b", "c", "d"], 0, 2), ["b", "c", "a", "d"]);
  assert.deepEqual(moveItem(["a", "b", "c", "d"], 3, 0), ["d", "a", "b", "c"]);
  assert.deepEqual(moveItem(["a", "b", "c"], 1, 99), ["a", "c", "b"]);
  assert.deepEqual(moveItem(["a", "b", "c"], 1, -5), ["b", "a", "c"]);
  assert.deepEqual(moveItem(["a", "b"], 5, 0), ["a", "b"]);
});
