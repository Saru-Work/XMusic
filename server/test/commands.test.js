const test = require("node:test");
const assert = require("node:assert/strict");
const { validateCommand } = require("../realtime/commands");

test("queue list and clear need nothing else", () => {
  assert.deepEqual(validateCommand({ type: "queue", action: "list", from: "ChatGPT" }), {
    type: "queue",
    from: "ChatGPT",
    action: "list",
  });
  assert.equal(validateCommand({ type: "queue", action: "clear" }).action, "clear");
});

test("queue move needs a song id and a position", () => {
  assert.deepEqual(validateCommand({ type: "queue", action: "move", songId: "a", to: 2, extra: 1 }), {
    type: "queue",
    from: "Remote",
    action: "move",
    songId: "a",
    to: 2,
  });
  assert.throws(() => validateCommand({ type: "queue", action: "move", to: 1 }), /songId/);
  assert.throws(() => validateCommand({ type: "queue", action: "move", songId: "a", to: -1 }), /to/);
  assert.throws(() => validateCommand({ type: "queue", action: "move", songId: "a", to: 1.5 }), /to/);
});

test("queue remove takes distinct song ids", () => {
  assert.deepEqual(validateCommand({ type: "queue", action: "remove", songIds: ["a", "b", "a"] }).songIds, ["a", "b"]);
  assert.throws(() => validateCommand({ type: "queue", action: "remove", songIds: [] }), /songIds/);
  assert.throws(() => validateCommand({ type: "queue", action: "remove", songIds: [""] }), /songIds/);
});

test("queue jump needs a song id; unknown actions are refused", () => {
  assert.equal(validateCommand({ type: "queue", action: "jump", songId: "x" }).songId, "x");
  assert.throws(() => validateCommand({ type: "queue", action: "jump" }), /songId/);
  assert.throws(() => validateCommand({ type: "queue", action: "shuffle" }), /queue action/);
  assert.throws(() => validateCommand({ type: "nope" }), /type must be/);
});
