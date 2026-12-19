// Shape checks for remote-control commands sent to a listener's browser.
// Returns the cleaned command, or throws an Error with `status = 400`.

const PLAY_MODES = ["replace", "next", "append"];
const CONTROL_ACTIONS = [
  "pause",
  "resume",
  "toggle",
  "next",
  "previous",
  "shuffle",
  "repeat",
  "autoplay",
  "speed",
  "sleep",
  "seek",
];
const REPEAT_MODES = ["off", "all", "one"];
const PLAYBACK_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const MAX_SLEEP_MINUTES = 480;
const MAX_SEEK_SECONDS = 86400;
const MAX_SONGS = 100;
// "list" reads the queue; the others change it. Songs are named by id (not
// position) so a change made in the tab in the meantime can't hit the wrong one.
const QUEUE_ACTIONS = ["list", "move", "remove", "clear", "jump"];

function invalid(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

const isText = (value) => typeof value === "string" && value.length > 0;

/** Keep only the song fields the player uses */
function cleanSong(song, i) {
  if (!song || typeof song !== "object") throw invalid(`songs[${i}] must be an object`);
  if (!isText(song._id) || !isText(song.title) || !isText(song.url)) {
    throw invalid(`songs[${i}] needs _id, title and url`);
  }
  const source = song.source === "youtube" ? "youtube" : "upload";
  if (source === "youtube" && !isText(song.youtubeId)) {
    throw invalid(`songs[${i}] is a YouTube song without youtubeId`);
  }
  const artist =
    song.artist && typeof song.artist === "object"
      ? { _id: String(song.artist._id ?? ""), title: String(song.artist.title ?? "") }
      : typeof song.artist === "string"
        ? song.artist
        : null;
  return {
    _id: song._id,
    title: song.title,
    url: song.url,
    duration: Number(song.duration) || 0,
    artist,
    ...(isText(song.album) && { album: song.album }),
    source,
    ...(source === "youtube" && { youtubeId: song.youtubeId }),
    ...(isText(song.channel) && { channel: song.channel }),
  };
}

function validateCommand(body) {
  if (!body || typeof body !== "object") throw invalid("Command must be an object");
  const from = isText(body.from) ? body.from.slice(0, 40) : "Remote";

  if (body.type === "play") {
    if (!Array.isArray(body.songs) || body.songs.length === 0) {
      throw invalid("play needs a non-empty songs array");
    }
    if (body.songs.length > MAX_SONGS) throw invalid(`play takes at most ${MAX_SONGS} songs`);
    const mode = body.mode ?? "replace";
    if (!PLAY_MODES.includes(mode)) throw invalid(`mode must be one of ${PLAY_MODES.join(", ")}`);
    if (body.shuffle !== undefined && typeof body.shuffle !== "boolean") {
      throw invalid("shuffle must be true or false");
    }
    return { type: "play", from, songs: body.songs.map(cleanSong), mode, shuffle: body.shuffle };
  }

  if (body.type === "control") {
    const { action, value } = body;
    if (!CONTROL_ACTIONS.includes(action)) {
      throw invalid(`action must be one of ${CONTROL_ACTIONS.join(", ")}`);
    }
    if (action === "shuffle" && typeof value !== "boolean") {
      throw invalid("shuffle needs value true or false");
    }
    if (action === "repeat" && !REPEAT_MODES.includes(value)) {
      throw invalid(`repeat needs value ${REPEAT_MODES.join(", ")}`);
    }
    if (action === "autoplay" && typeof value !== "boolean") {
      throw invalid("autoplay needs value true or false");
    }
    if (action === "speed" && !PLAYBACK_SPEEDS.includes(value)) {
      throw invalid(`speed needs value ${PLAYBACK_SPEEDS.join(", ")}`);
    }
    if (action === "sleep") {
      const validKeyword = value === "off" || value === "end";
      const validMinutes = Number.isInteger(value) && value >= 1 && value <= MAX_SLEEP_MINUTES;
      if (!validKeyword && !validMinutes) {
        throw invalid(`sleep needs "off", "end", or an integer number of minutes (1-${MAX_SLEEP_MINUTES})`);
      }
    }
    if (action === "seek" && !(typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_SEEK_SECONDS)) {
      throw invalid(`seek needs a non-negative number of seconds (0-${MAX_SEEK_SECONDS})`);
    }
    const needsValue = ["shuffle", "repeat", "autoplay", "speed", "sleep", "seek"].includes(action);
    return {
      type: "control",
      from,
      action,
      ...(needsValue && { value }),
    };
  }

  if (body.type === "queue") {
    const { action } = body;
    if (!QUEUE_ACTIONS.includes(action)) {
      throw invalid(`queue action must be one of ${QUEUE_ACTIONS.join(", ")}`);
    }
    if (action === "move" || action === "jump") {
      if (!isText(body.songId)) throw invalid(`${action} needs a songId`);
    }
    if (action === "move" && !(Number.isInteger(body.to) && body.to >= 0)) {
      throw invalid("move needs `to`, a queue position from 0");
    }
    if (action === "remove") {
      if (!Array.isArray(body.songIds) || body.songIds.length === 0 || !body.songIds.every(isText)) {
        throw invalid("remove needs a non-empty songIds array");
      }
      if (body.songIds.length > MAX_SONGS) throw invalid(`remove takes at most ${MAX_SONGS} songs`);
    }
    return {
      type: "queue",
      from,
      action,
      ...((action === "move" || action === "jump") && { songId: body.songId }),
      ...(action === "move" && { to: body.to }),
      ...(action === "remove" && { songIds: [...new Set(body.songIds)] }),
    };
  }

  throw invalid('type must be "play", "control" or "queue"');
}

module.exports = { validateCommand, PLAYBACK_SPEEDS, MAX_SLEEP_MINUTES };
