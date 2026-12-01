// Reordering a playlist's songs. A new order is only accepted when it holds
// exactly the songs the playlist has now, so a page that's out of date (a
// song was added or removed elsewhere meanwhile) can't drop or revive songs.

class OrderError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

/**
 * current: the playlist's song ids now; wanted: the same ids in the new order.
 * Returns `wanted` as strings, or throws an OrderError.
 */
function checkOrder(current, wanted) {
  if (!Array.isArray(wanted) || wanted.some((id) => typeof id !== "string")) {
    throw new OrderError("songIds must be a list of song ids", 400);
  }
  const now = current.map(String);
  const sameSongs =
    wanted.length === now.length &&
    new Set(wanted).size === wanted.length &&
    wanted.every((id) => now.includes(id));
  if (!sameSongs) {
    throw new OrderError("The playlist changed since it was loaded. Reload it and try again.");
  }
  return wanted;
}

/** `ids` with the item at `from` moved to `to` (both 0-based, clamped) */
function moveItem(ids, from, to) {
  const list = [...ids];
  if (from < 0 || from >= list.length) return list;
  const target = Math.max(0, Math.min(to, list.length - 1));
  const [item] = list.splice(from, 1);
  list.splice(target, 0, item);
  return list;
}

module.exports = { checkOrder, moveItem, OrderError };
