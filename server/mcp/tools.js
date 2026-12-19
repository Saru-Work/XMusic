// The tools ChatGPT (or any MCP client) can call. Each MCP request builds
// these for one listener (`userId`); they find music in the catalog and send
// it to that listener's open XMusic tab through the remote-control hub.

const { z } = require("zod");
const { validateCommand, PLAYBACK_SPEEDS, MAX_SLEEP_MINUTES } = require("../realtime/commands");
const { pickDevice, sendCommand, notifyLibraryChanged, RemoteError } = require("../realtime/hub");
const { searchYouTube, getYouTubeVideo } = require("../youtube");
const { resolveItems, youtubeIdOf } = require("./resolve");
const { officialResults } = require("../youtubeOfficial");
const {
  searchSongs,
  searchCollections,
  collectionSongs,
  listPlaylists,
  youtubeToPlayerSong,
} = require("./library");
const library = require("./playlists");
const { QueueError, findInQueue, targetIndex, describeQueue, queueData, queueSongs, QUEUE_PARTS } = require("./queue");
const { HistoryError, historySongs } = require("./history");
const { getTasteProfile } = require("./taste");
const { getRadioRecommendations, discoverCatalog } = require("./discover");

const FROM = "ChatGPT";
const MAX_PLAY_ITEMS = 50;
const MAX_COLLECTION_SONGS = 100;

// ---- results -------------------------------------------------------------

const result = (text, structuredContent) => ({
  content: [{ type: "text", text }],
  ...(structuredContent && { structuredContent }),
});
const failure = (text) => ({ content: [{ type: "text", text }], isError: true });

/** Compact song for tool output; `id` can be passed back to `play` */
function brief(song) {
  return {
    id: song._id,
    title: song.title,
    artist: (song.artist && typeof song.artist === "object" ? song.artist.title : null) ?? song.channel ?? null,
    duration: song.duration || 0,
    source: song.source,
  };
}

/** Answers where the songs are loaded but not audible yet */
const HELD = ["autoplay_blocked", "waiting_for_tab"];

/** `held`: loaded, but the browser hasn't let it start yet */
function describeNowPlaying(now, { held = false } = {}) {
  if (!now?.song) return "Nothing is loaded in the player.";
  const by = now.song.artist ? ` by ${now.song.artist}` : "";
  const state = held ? "Ready to play" : now.isPlaying ? "Now playing" : "Paused on";
  const lines = [`${state} "${now.song.title}"${by} (song ${now.position} of ${now.queueLength}).`];
  if (now.upNext?.length) lines.push(`Up next: ${now.upNext.map((t) => `"${t}"`).join(", ")}.`);
  const autoplayPart = typeof now.autoplay === "boolean" ? `, autoplay ${now.autoplay ? "on" : "off"}` : "";
  lines.push(`Shuffle ${now.shuffle ? "on" : "off"}, repeat ${now.repeat}${autoplayPart}.`);
  return lines.join(" ");
}

/** What to tell ChatGPT when the tab answered but something didn't work */
function explainProblem(answer) {
  if (answer.reason === "waiting_for_tab") {
    return "The songs are loaded, but the browser won't start them while the XMusic tab is in the background. Tell the user to switch to the XMusic tab: playback starts by itself as soon as they do (no click needed).";
  }
  if (answer.reason === "autoplay_blocked") {
    return "The songs are loaded, but the browser blocked autoplay because the XMusic tab hasn't been clicked since it was opened. Ask the user to click anywhere in the XMusic tab once; playback starts on that click.";
  }
  return answer.message || `The player reported: ${answer.reason}.`;
}

/** Sends a command to the listener's tab; turns hub errors into tool errors */
async function send(userId, command) {
  try {
    return { answer: await sendCommand(userId, validateCommand({ from: FROM, ...command })) };
  } catch (err) {
    if (err instanceof RemoteError) {
      return { error: failure(err.code === "no_device" ? `${err.message} XMusic only plays in an open browser tab.` : err.message) };
    }
    throw err;
  }
}

/** "a", "b" and 3 more */
function titles(list, max = 5) {
  const shown = list.slice(0, max).map((t) => `"${t}"`).join(", ");
  return list.length > max ? `${shown} and ${list.length - max} more` : shown;
}

const missingText = (missing) =>
  missing.length ? ` Couldn't find: ${missing.map((m) => JSON.stringify(m.item.query ?? m.item.id)).join(", ")}.` : "";

/** Runs a library change; problems the listener should hear about become tool errors */
async function libraryCall(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof library.LibraryError) return failure(err.message);
    throw err;
  }
}

function playResult(answer, { intro, missing = [] }) {
  const parts = [intro];
  if (!answer.ok) parts.push(explainProblem(answer));
  parts.push(describeNowPlaying(answer.nowPlaying, { held: HELD.includes(answer.reason) }));
  if (missing.length) {
    parts.push(`Couldn't find: ${missing.map((m) => JSON.stringify(m.item.query ?? m.item.id)).join(", ")}.`);
  }
  return result(parts.join(" "), {
    ok: answer.ok,
    ...(answer.reason && { reason: answer.reason }),
    nowPlaying: answer.nowPlaying,
    ...(missing.length && { missing: missing.map((m) => ({ ...m.item, reason: m.reason })) }),
  });
}

// ---- schemas -------------------------------------------------------------

const playMode = z
  .enum(["replace", "next", "append"])
  .default("replace")
  .nullable()
  .describe('"replace" starts these songs now (default); "next" plays them after the current song; "append" adds them to the end of the queue.');

const shuffle = z.boolean().nullish().describe("Turn shuffle on or off for this queue. Leave out to keep the listener's setting.");

const songItem = z
  .object({
    id: z.string().nullish().describe("A song id from search_music, get_playlist or get_now_playing (library id or yt:<videoId>)."),
    query: z.string().max(200).nullish().describe('Song to look up, best as "Title Artist", or a YouTube link.'),
  })
  .refine((item) => item.id || item.query, "Each item needs an id or a query");
const songItems = z.array(songItem);

const playlistRef = z
  .string()
  .min(1)
  .max(200)
  .describe("One of the listener's playlists: its id (from list_my_library) or its name.");

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
const playerChange = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };
const queueItem = z
  .object({
    position: z.number().int().min(1).nullish().describe("The song's position in the queue (1 = first), as get_queue shows it."),
    id: z.string().nullish().describe("The song's id from get_queue."),
    query: z.string().max(200).nullish().describe('Words from the title and / or artist of a song in the queue, e.g. "easy on me".'),
  })
  .refine((item) => item.position || item.id || item.query, "Say which song: a position, id or query")
  .describe("A song that is already in the queue.");

const libraryChange = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const libraryRemove = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

// ---- tools ---------------------------------------------------------------

/** The scope a token needs for each tool */
const TOOL_SCOPES = {
  search_music: "music:read",
  get_now_playing: "music:read",
  get_queue: "music:read",
  list_my_library: "music:read",
  get_taste_profile: "music:read",
  get_radio: "music:read",
  discover_music: "music:read",
  play: "player:control",
  play_collection: "player:control",
  control_playback: "player:control",
  set_player_options: "player:control",
  move_in_queue: "player:control",
  remove_from_queue: "player:control",
  skip_to_song: "player:control",
  clear_queue: "player:control",
  create_playlist: "library:write",
  add_to_playlist: "library:write",
  remove_from_playlist: "library:write",
  move_in_playlist: "library:write",
  update_playlist: "library:write",
  delete_playlist: "library:write",
  like_songs: "library:write",
  unlike_songs: "library:write",
  // Reading one of your own playlists is only useful for changing it
  get_playlist: "library:write",
};

function registerTools(server, { userId, scopes = Object.values(TOOL_SCOPES) }) {
  // Only offer what the listener allowed this app to do
  const register = (name, config, handler) => {
    if (scopes.includes(TOOL_SCOPES[name])) server.registerTool(name, config, handler);
  };

  register(
    "search_music",
    {
      title: "Search music",
      description:
        "Search the listener's XMusic library (songs, albums, artists, playlists) and, unless turned off, YouTube. " +
        "XMusic has no mood or genre tags: to find music for a mood (e.g. sad, upbeat), think of fitting songs yourself and pass them to `play` as queries, or search for words likely to be in titles. " +
        "Returned song ids can be passed to `play`; album / artist / playlist ids to `play_collection`. " +
        "YouTube results only include official uploads (from the artist, the label or YouTube's auto-generated art tracks), best match first; " +
        "status edits, slowed / lofi / 8D versions, covers, short clips and re-uploads by other channels are left out unless the query asks for that version (e.g. \"... slowed\", \"... cover\"). " +
        "A YouTube link or video id as the query is looked up directly and returns that video's real title: this works even when the daily YouTube search limit is reached.",
      inputSchema: {
        query: z
          .string()
          .min(1)
          .max(200)
          .describe("Words to search for (a title, artist, album or playlist name), or a YouTube link / video id to look up."),
        limit: z.number().int().min(1).max(25).default(10).nullable().describe("Maximum songs per source."),
        include_youtube: z.boolean().default(true).nullable().describe("Also search YouTube."),
      },
      annotations: { ...readOnly, openWorldHint: true },
    },
    async ({ query, limit: maxSongs, include_youtube: withYoutube }) => {
      const limit = maxSongs ?? 10;
      const include_youtube = withYoutube ?? true;
      // A YouTube link / id: look the one video up (free, no search quota)
      const linked = youtubeIdOf(query) ?? (/^[A-Za-z0-9_-]{11}$/.test(query.trim()) ? query.trim() : null);
      if (linked) {
        try {
          const song = brief(youtubeToPlayerSong(await getYouTubeVideo(linked)));
          return result(`That YouTube video is "${song.title}" by ${song.artist}. Its id for \`play\` is ${song.id}.`, {
            library: { songs: [], albums: [], artists: [], playlists: [] },
            youtube: [song],
          });
        } catch (err) {
          return failure(err.status ? err.message : "Couldn't look that YouTube video up.");
        }
      }
      const [songs, collections] = await Promise.all([searchSongs(query, limit), searchCollections(query)]);
      let youtube = [];
      let youtubeNote = null;
      let unofficial = 0;
      if (include_youtube) {
        try {
          const { results, hidden } = officialResults(await searchYouTube(query), query);
          youtube = results.slice(0, limit).map(youtubeToPlayerSong);
          unofficial = hidden;
        } catch (err) {
          youtubeNote = err.status ? err.message : "YouTube search failed.";
        }
      }
      const data = {
        library: { songs: songs.map(brief), ...collections },
        youtube: youtube.map(brief),
        ...(youtubeNote && { youtubeNote }),
        ...(unofficial > 0 && { youtubeUnofficialLeftOut: unofficial }),
      };
      const counts = [
        `${songs.length} library songs`,
        `${collections.albums.length} albums`,
        `${collections.artists.length} artists`,
        `${collections.playlists.length} playlists`,
        include_youtube ? `${youtube.length} official YouTube songs${unofficial ? ` (${unofficial} unofficial uploads left out)` : ""}` : null,
      ].filter(Boolean);
      return result(`Found ${counts.join(", ")} for "${query}".${youtubeNote ? ` (${youtubeNote})` : ""}\n${JSON.stringify(data)}`, data);
    },
  );

  register(
    "play",
    {
      title: "Play songs",
      description:
        "Play songs in the listener's open XMusic browser tab. Give each song as an `id` (from search_music), a `query` " +
        '("Someone Like You Adele") or a YouTube link; queries match the library first, then the official YouTube upload (from the artist or label; status edits, slowed / lofi versions, covers and re-uploads are never played unless the query asks for that version). ' +
        "If YouTube search is unavailable (daily limit), YouTube links and ids still play, and the result shows each video's real title so you can confirm it's the right one. " +
        "For a request like \"play some sad songs\", choose 8-15 fitting songs yourself and pass them as queries. " +
        "For songs already in the queue, use move_in_queue (play one next) or skip_to_song instead of adding them again.",
      inputSchema: {
        items: songItems.min(1).max(MAX_PLAY_ITEMS),
        mode: playMode,
        shuffle,
      },
      annotations: { ...playerChange, openWorldHint: true },
    },
    async ({ items, mode: playAs, shuffle: shuffleOn }) => {
      const mode = playAs ?? "replace";
      const { songs, missing } = await resolveItems(items);
      if (!songs.length) {
        return failure(`None of the songs could be found: ${missing.map((m) => `${JSON.stringify(m.item.query ?? m.item.id)} (${m.reason})`).join(", ")}.`);
      }
      const { answer, error } = await send(userId, { type: "play", songs, mode, shuffle: shuffleOn ?? undefined });
      if (error) return error;
      const intro =
        mode === "replace"
          ? `Sent ${songs.length} song${songs.length === 1 ? "" : "s"} to XMusic.`
          : `Added ${songs.length} song${songs.length === 1 ? "" : "s"} ${mode === "next" ? "to play next" : "to the end of the queue"}.`;
      return playResult(answer, { intro, missing });
    },
  );

  register(
    "play_collection",
    {
      title: "Play a playlist, album, artist or liked songs",
      description:
        "Play every song of a playlist, album or artist (id from search_music or list_my_library), or the listener's liked songs.",
      inputSchema: {
        type: z.enum(["playlist", "album", "artist", "liked"]),
        id: z.string().nullish().describe("Required unless type is \"liked\"."),
        mode: playMode,
        shuffle,
      },
      annotations: playerChange,
    },
    async ({ type, id, mode: playAs, shuffle: shuffleOn }) => {
      const mode = playAs ?? "replace";
      if (type !== "liked" && !id) return failure(`An id is needed to play ${type === "album" || type === "artist" ? "an" : "a"} ${type}.`);
      const collection = await collectionSongs(type, id, userId);
      if (!collection) return failure(`That ${type} wasn't found.`);
      if (!collection.songs.length) return failure(`"${collection.title}" has no songs that can be played.`);
      const songs = collection.songs.slice(0, MAX_COLLECTION_SONGS);
      const { answer, error } = await send(userId, { type: "play", songs, mode, shuffle: shuffleOn ?? undefined });
      if (error) return error;
      return playResult(answer, { intro: `Sent ${songs.length} songs from "${collection.title}" to XMusic.` });
    },
  );

  register(
    "control_playback",
    {
      title: "Control playback",
      description: "Pause, resume, skip, go back, or change shuffle / repeat in the listener's XMusic tab.",
      inputSchema: {
        action: z.enum([
          "pause",
          "resume",
          "next",
          "previous",
          "shuffle_on",
          "shuffle_off",
          "repeat_off",
          "repeat_all",
          "repeat_one",
        ]),
      },
      annotations: playerChange,
    },
    async ({ action }) => {
      const [name, value] = action.split("_");
      const command =
        name === "shuffle"
          ? { type: "control", action: "shuffle", value: value === "on" }
          : name === "repeat"
            ? { type: "control", action: "repeat", value }
            : { type: "control", action };
      const { answer, error } = await send(userId, command);
      if (error) return error;
      const held = HELD.includes(answer.reason);
      const text = answer.ok
        ? describeNowPlaying(answer.nowPlaying)
        : `${explainProblem(answer)} ${describeNowPlaying(answer.nowPlaying, { held })}`;
      return result(text, {
        ok: answer.ok,
        ...(answer.reason && { reason: answer.reason }),
        nowPlaying: answer.nowPlaying,
      });
    },
  );

  register(
    "set_player_options",
    {
      title: "Set player session options",
      description:
        "Change playback session settings in the listener's XMusic tab: toggle autoplay (song radio), " +
        "set playback speed (0.5, 0.75, 1, 1.25, 1.5, or 2), set or cancel a sleep timer (\"off\", \"end\" for end of song, or minutes 1-480), " +
        "or seek to a position (in seconds) in the current song. Pass one or more options.",
      inputSchema: {
        autoplay: z.boolean().nullish().describe("Turn autoplay (song radio when queue ends) on or off."),
        speed: z
          .number()
          .refine((v) => PLAYBACK_SPEEDS.includes(v), `Must be one of ${PLAYBACK_SPEEDS.join(", ")}`)
          .nullish()
          .describe("Playback speed multiplier: 0.5, 0.75, 1, 1.25, 1.5, or 2."),
        sleep_timer: z
          .union([z.enum(["off", "end"]), z.number().int().min(1).max(MAX_SLEEP_MINUTES)])
          .nullish()
          .describe('"off" to cancel, "end" to pause after the current song, or a number of minutes (1-480).'),
        seek_seconds: z.number().min(0).max(86400).nullish().describe("Jump to this position (in seconds) in the current song."),
      },
      annotations: playerChange,
    },
    async ({ autoplay, speed, sleep_timer, seek_seconds }) => {
      const steps = [];
      if (autoplay !== null && autoplay !== undefined) {
        steps.push({ label: `autoplay ${autoplay ? "on" : "off"}`, command: { type: "control", action: "autoplay", value: autoplay } });
      }
      if (speed !== null && speed !== undefined) {
        steps.push({ label: `speed ${speed}x`, command: { type: "control", action: "speed", value: speed } });
      }
      if (sleep_timer !== null && sleep_timer !== undefined) {
        const label = sleep_timer === "off" ? "sleep timer off" : sleep_timer === "end" ? "sleep timer at end of song" : `sleep timer ${sleep_timer} min`;
        steps.push({ label, command: { type: "control", action: "sleep", value: sleep_timer } });
      }
      if (seek_seconds !== null && seek_seconds !== undefined) {
        steps.push({ label: `seek to ${Math.round(seek_seconds)}s`, command: { type: "control", action: "seek", value: seek_seconds } });
      }
      if (!steps.length) {
        return failure("Specify at least one option: autoplay, speed, sleep_timer, or seek_seconds.");
      }

      const applied = [];
      let lastAnswer = null;
      for (const step of steps) {
        const { answer, error } = await send(userId, step.command);
        if (error) return error;
        lastAnswer = answer;
        if (!answer.ok) {
          return result(
            `${explainProblem(answer)} ${describeNowPlaying(answer.nowPlaying)}`,
            { ok: false, reason: answer.reason, applied, nowPlaying: answer.nowPlaying },
          );
        }
        applied.push(step.label);
      }
      return result(
        `Updated player options: ${applied.join(", ")}. ${describeNowPlaying(lastAnswer.nowPlaying)}`,
        { ok: true, applied, nowPlaying: lastAnswer.nowPlaying },
      );
    },
  );

  register(
    "get_now_playing",
    {
      title: "What's playing",
      description:
        "What the listener's XMusic tab is playing right now, plus the next few songs and shuffle / repeat. For the whole queue with positions, use get_queue.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => {
      const device = pickDevice(userId);
      if (!device) return failure("No XMusic tab is open. Open XMusic in the browser and log in.");
      return result(describeNowPlaying(device.nowPlaying), { nowPlaying: device.nowPlaying, device: device.label });
    },
  );

  register(
    "get_taste_profile",
    {
      title: "Get listening taste profile",
      description:
        "Summarize the listener's recent listening habits: top songs, top artists/channels, frequently skipped tracks " +
        "(to avoid recommending), completion rate, total listening minutes, and peak time of day. " +
        "Use this before picking songs for open-ended requests like \"play something I'd like\" or \"be my DJ\".",
      inputSchema: {
        days: z.number().int().min(1).max(365).nullish().describe("How many days of history to analyze (default 30)."),
        limit: z.number().int().min(1).max(25).nullish().describe("Max songs/artists per list (default 10)."),
        utc_offset_minutes: z
          .number()
          .int()
          .min(-720)
          .max(840)
          .nullish()
          .describe("Listener's timezone offset from UTC in minutes (e.g. 330 for +05:30) for accurate time-of-day buckets."),
      },
      annotations: readOnly,
    },
    async ({ days, limit, utc_offset_minutes }) => {
      const profile = await getTasteProfile(userId, {
        days: days ?? undefined,
        limit: limit ?? undefined,
        utcOffsetMinutes: utc_offset_minutes ?? undefined,
      });
      if (!profile.summary.totalPlays) {
        return result(`No listening history found in the last ${profile.days} days.`, profile);
      }
      const { summary, topArtists, topSongs, frequentlySkipped } = profile;
      const parts = [
        `Last ${profile.days} days: ${summary.totalPlays} plays (${summary.totalMinutes} min, ${summary.completionRate}% completed).`,
      ];
      if (topArtists.length) {
        parts.push(`Top artists: ${topArtists.slice(0, 5).map((a) => `${a.name} (${a.plays})`).join(", ")}.`);
      }
      if (topSongs.length) {
        parts.push(`Top songs: ${titles(topSongs.map((s) => s.title))}.`);
      }
      if (frequentlySkipped.length) {
        parts.push(`Frequently skipped: ${titles(frequentlySkipped.map((s) => s.title))}.`);
      }
      if (summary.peakTimeOfDay) {
        parts.push(`Peak listening time: ${summary.peakTimeOfDay.replace("_", " ")}.`);
      }
      return result(`${parts.join(" ")}\n${JSON.stringify(profile)}`, profile);
    },
  );

  register(
    "get_radio",
    {
      title: "Get song radio recommendations",
      description:
        "Get similar songs from XMusic's song radio engine (same artist/album, co-liked playlists, " +
        "songs you played after them, and official YouTube fallback). Pass seed songs, or leave `items` empty " +
        "to base radio on what's playing now (or your recent history). Returned song ids can be passed to `play` or `add_to_playlist`.",
      inputSchema: {
        items: songItems.max(5).nullish().describe("Seed songs (ids, queries, or YouTube links). Leave empty to use the current or most recent song."),
        exclude: z.array(z.string().max(64)).max(100).nullish().describe("Song ids or yt:<videoId> keys to exclude."),
        limit: z.number().int().min(1).max(20).nullish().describe("Max songs to return (default 10)."),
      },
      annotations: { ...readOnly, openWorldHint: true },
    },
    async ({ items, exclude, limit }) => {
      const radio = await getRadioRecommendations(userId, {
        items: items ?? undefined,
        exclude: exclude ?? undefined,
        limit: limit ?? undefined,
      });
      if (!radio.seeds.length) {
        return failure("No seed songs found (pass `items`, play a song in XMusic, or listen to something first)." + missingText(radio.missing));
      }
      if (!radio.songs.length) {
        return result(`No radio recommendations found based on ${titles(radio.seeds.map((s) => s.title))}.${missingText(radio.missing)}`, radio);
      }
      return result(
        `Found ${radio.songs.length} radio songs based on ${titles(radio.seeds.map((s) => s.title))} (${radio.source}): ${titles(radio.songs.map((s) => s.title))}.${missingText(radio.missing)}\n${JSON.stringify(radio)}`,
        radio,
      );
    },
  );

  register(
    "discover_music",
    {
      title: "Discover fresh music",
      description:
        "Browse random fresh songs, albums, and playlists from XMusic's catalog, plus trending music, albums, and playlists from YouTube. " +
        "Great for open-ended discovery when you want to recommend something new without searching a specific title.",
      inputSchema: {
        limit: z.number().int().min(1).max(15).nullish().describe("Max items per section (default 8)."),
        include_youtube: z.boolean().nullish().describe("Also fetch trending YouTube music, albums, and playlists (default true)."),
      },
      annotations: { ...readOnly, openWorldHint: true },
    },
    async ({ limit, include_youtube }) => {
      const data = await discoverCatalog(userId, {
        limit: limit ?? undefined,
        includeYouTube: include_youtube ?? true,
      });
      const counts = [
        `${data.catalog.songs.length} XMusic songs`,
        `${data.catalog.albums.length} albums`,
        `${data.catalog.playlists.length} playlists`,
        data.youtube ? `${data.youtube.tracks.length} trending YouTube tracks` : null,
      ].filter(Boolean);
      return result(
        `Discovered ${counts.join(", ")}.${data.youtubeNote ? ` (${data.youtubeNote})` : ""}\n${JSON.stringify(data)}`,
        data,
      );
    },
  );

  // ---- the play queue in the listener's tab -------------------------------

  /** Asks the tab for its queue: { queue } or { error } */
  async function readQueue() {
    const { answer, error } = await send(userId, { type: "queue", action: "list" });
    if (error) return { error };
    if (!answer.queue) return { error: failure("The XMusic tab is running an old version. Ask the listener to reload it.") };
    return { queue: answer.queue };
  }

  /** Tool output for a queue command's answer */
  function queueResult(answer, intro) {
    const parts = [intro];
    if (!answer.ok) parts.push(answer.reason === "not_in_queue" ? answer.message : explainProblem(answer));
    parts.push(describeQueue(answer.queue));
    return result(parts.filter(Boolean).join(" "), {
      ok: answer.ok,
      ...(answer.reason && { reason: answer.reason }),
      ...queueData(answer.queue),
    });
  }

  /** Runs a queue tool; QueueErrors (song not found, ambiguous) become tool errors */
  async function queueCall(fn) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof QueueError) return failure(err.message);
      throw err;
    }
  }

  register(
    "get_queue",
    {
      title: "Show the queue",
      description:
        "The listener's whole play queue with positions: songs already played, the one playing and everything coming up " +
        "(songs marked autoplay were added by song radio). Positions and ids can be passed to move_in_queue, remove_from_queue and skip_to_song.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => {
      const { queue, error } = await readQueue();
      if (error) return error;
      return queueResult({ ok: true, queue }, "");
    },
  );

  register(
    "move_in_queue",
    {
      title: "Move a song in the queue",
      description:
        'Move a song that is already in the queue: to play "next" (right after the current song), "last" (after the songs the listener picked, before autoplay ones) or to a position. ' +
        "To add a new song, use `play` with mode \"next\" or \"append\" instead.",
      inputSchema: {
        item: queueItem,
        to: z
          .union([z.enum(["next", "last"]), z.number().int().min(1)])
          .describe('"next", "last" or a position (1 = first).'),
      },
      annotations: playerChange,
    },
    async ({ item, to }) =>
      queueCall(async () => {
        const { queue, error } = await readQueue();
        if (error) return error;
        const from = findInQueue(queue, item);
        const song = queue.songs[from];
        if (from === queue.index && to === "next") return failure(`"${song.title}" is the song playing now.`);
        const target = targetIndex(queue, from, to);
        const sent = await send(userId, { type: "queue", action: "move", songId: song.id, to: target });
        if (sent.error) return sent.error;
        const intro = target === from ? `"${song.title}" is already there.` : `Moved "${song.title}" to position ${target + 1}.`;
        return queueResult(sent.answer, intro);
      }),
  );

  register(
    "remove_from_queue",
    {
      title: "Remove songs from the queue",
      description:
        "Take songs out of the listener's queue (by position, id or name from get_queue). The song playing now can't be removed: skip it with control_playback instead.",
      inputSchema: { items: z.array(queueItem).min(1).max(MAX_PLAY_ITEMS) },
      annotations: { ...playerChange, destructiveHint: true },
    },
    async ({ items }) =>
      queueCall(async () => {
        const { queue, error } = await readQueue();
        if (error) return error;
        // Find them all before changing anything: positions refer to this queue
        const picked = new Map(items.map((item) => [findInQueue(queue, item), item]));
        const playing = picked.has(queue.index) ? queue.songs[queue.index] : null;
        picked.delete(queue.index);
        const notes = playing ? [`"${playing.title}" is playing now, so it stays (skip it with control_playback).`] : [];
        if (!picked.size) return failure(notes.join(" ") || "Nothing to remove.");
        const songs = [...picked.keys()].sort((a, b) => a - b).map((i) => queue.songs[i]);
        const sent = await send(userId, { type: "queue", action: "remove", songIds: songs.map((s) => s.id) });
        if (sent.error) return sent.error;
        const left = new Set(sent.answer.queue.songs.map((s) => s.id));
        const removed = songs.filter((s) => !left.has(s.id));
        const intro = removed.length
          ? `Removed ${titles(removed.map((s) => s.title))} from the queue.`
          : "Nothing was removed (the queue changed in the meantime).";
        return queueResult(sent.answer, [intro, ...notes].join(" "));
      }),
  );

  register(
    "skip_to_song",
    {
      title: "Skip to a song in the queue",
      description:
        "Start playing a song that is already in the queue (by position, id or name from get_queue), keeping the rest of the queue as it is. " +
        "Songs between the current one and it count as played; to keep them for later, move the song to play next with move_in_queue and skip once instead.",
      inputSchema: { item: queueItem },
      annotations: playerChange,
    },
    async ({ item }) =>
      queueCall(async () => {
        const { queue, error } = await readQueue();
        if (error) return error;
        const song = queue.songs[findInQueue(queue, item)];
        const sent = await send(userId, { type: "queue", action: "jump", songId: song.id });
        if (sent.error) return sent.error;
        const held = HELD.includes(sent.answer.reason);
        return queueResult(sent.answer, held ? `Skipped to "${song.title}".` : sent.answer.ok ? `Now playing "${song.title}".` : "");
      }),
  );

  register(
    "clear_queue",
    {
      title: "Clear the upcoming songs",
      description:
        "Remove every song after the one playing now (the current song keeps playing). To replace the queue with new songs, use `play` instead.",
      inputSchema: {},
      annotations: { ...playerChange, destructiveHint: true, idempotentHint: true },
    },
    async () => {
      const sent = await send(userId, { type: "queue", action: "clear" });
      if (sent.error) return sent.error;
      if (!sent.answer.queue) return failure("The XMusic tab is running an old version. Ask the listener to reload it.");
      return queueResult(sent.answer, "Cleared the upcoming songs.");
    },
  );

  register(
    "list_my_library",
    {
      title: "List my playlists or liked songs",
      description: "The listener's own playlists (ids for play_collection) or their liked songs.",
      inputSchema: { kind: z.enum(["playlists", "liked"]) },
      annotations: readOnly,
    },
    async ({ kind }) => {
      if (kind === "playlists") {
        const playlists = await listPlaylists(userId);
        return result(
          playlists.length ? `${playlists.length} playlists:\n${JSON.stringify(playlists)}` : "The listener has no playlists.",
          { playlists },
        );
      }
      const liked = await collectionSongs("liked", null, userId);
      const songs = (liked?.songs ?? []).slice(0, MAX_COLLECTION_SONGS).map(brief);
      return result(songs.length ? `${songs.length} liked songs:\n${JSON.stringify(songs)}` : "The listener hasn't liked any songs.", { songs });
    },
  );

  // ---- the listener's own library (playlists, liked songs) ----------------

  const changed = (change) => notifyLibraryChanged(userId, change);
  const canPlay = scopes.includes(TOOL_SCOPES.play);

  register(
    "create_playlist",
    {
      title: "Create a playlist",
      description:
        "Create a new playlist in the listener's XMusic library, optionally filled with songs right away. " +
        'Songs are given like in `play` (ids from search_music, or queries like "Title Artist"; YouTube results are saved too). ' +
        'For a request like "make me a workout playlist", pick 15-30 fitting songs yourself and pass them as queries. ' +
        "Set `play` to also start it in the listener's XMusic tab. " +
        'To save what they are listening to ("save this queue as a playlist"), set `from_queue`; ' +
        'to make one from what they listened to ("a playlist of what I played this week", "my most played this month"), set `from_history`. ' +
        "Songs from the queue come first, then from history, then `items`; each song is saved once.",
      inputSchema: {
        title: z.string().min(1).max(100).describe("The playlist's name."),
        description: z.string().max(300).nullish().describe("A short description shown on the playlist page."),
        items: songItems.max(MAX_PLAY_ITEMS).nullish().describe("Songs to put in it, in order."),
        from_queue: z
          .enum(QUEUE_PARTS)
          .nullish()
          .describe(
            'Fill it from the play queue in the listener\'s tab: "all" of it, the songs "played" so far (up to the current one) or the current and "upcoming" ones.',
          ),
        include_autoplay: z
          .boolean()
          .nullish()
          .describe("With from_queue: also save the songs song radio added (default false: only songs the listener picked)."),
        from_history: z
          .object({
            since: z
              .string()
              .describe('Start of the period, as an ISO date or date-time with the listener\'s time zone, e.g. "2026-12-01" or "2026-12-07T18:00:00+05:30".'),
            until: z.string().nullish().describe("End of the period (not included), same format. Default: now."),
            order: z
              .enum(["recent", "most_played"])
              .nullish()
              .describe('"recent": last played first (default); "most_played": most played first.'),
            limit: z.number().int().min(1).max(library.MAX_PLAYLIST_SONGS).nullish().describe("Most songs to take (default 50)."),
            include_skipped: z.boolean().nullish().describe("Also take songs that were skipped in the first seconds (default false)."),
          })
          .nullish()
          .describe("Fill it from the listener's listening history in a period; each song once."),
        play: z.boolean().nullish().describe("Also start playing it now (default false)."),
        shuffle,
      },
      annotations: { ...libraryChange, openWorldHint: true },
    },
    async ({ title, description, items, from_queue, include_autoplay, from_history, play, shuffle: shuffleOn }) =>
      libraryCall(async () => {
        const sources = [];
        if (from_queue) {
          const { queue, error } = await readQueue();
          if (error) return error;
          const fromQueue = await queueSongs(queue, { part: from_queue, includeAutoplay: include_autoplay ?? false });
          sources.push({ songs: fromQueue, empty: `There are no ${from_queue === "all" ? "" : `${from_queue} `}songs in the queue to save.` });
        }
        if (from_history) {
          let found;
          try {
            found = await historySongs(userId, {
              since: from_history.since,
              until: from_history.until,
              order: from_history.order ?? "recent",
              limit: from_history.limit ?? 50,
              includeSkipped: from_history.include_skipped ?? false,
            });
          } catch (err) {
            if (err instanceof HistoryError) return failure(err.message);
            throw err;
          }
          sources.push({ songs: found.songs, empty: "The listener didn't listen to anything in that period." });
        }
        const { songs: picked, missing } = items?.length ? await resolveItems(items) : { songs: [], missing: [] };
        sources.push({ songs: picked });

        const seen = new Set();
        const all = sources.flatMap((s) => s.songs).filter((song) => !seen.has(song._id) && seen.add(song._id));
        if ((from_queue || from_history) && !all.length) {
          return failure(`Nothing to save, so no playlist was created. ${sources.map((s) => s.empty).filter(Boolean).join(" ")}`);
        }
        const songs = all.slice(0, library.MAX_PLAYLIST_SONGS);

        const made = await library.createPlaylist(userId, { title, description, songs });
        changed({ kind: "playlists", playlistId: made.playlist.id });
        const parts = [
          `Created the playlist "${made.playlist.title}" (id ${made.playlist.id}) with ${made.playlist.songCount} song${made.playlist.songCount === 1 ? "" : "s"}.`,
        ];
        if (all.length > songs.length) parts.push(`${all.length - songs.length} more didn't fit (playlists hold up to ${library.MAX_PLAYLIST_SONGS}).`);
        if (made.failed.length) parts.push(`Couldn't save: ${titles(made.failed)}.`);
        const data = { playlist: made.playlist, ...(missing.length && { missing: missing.map((m) => ({ ...m.item, reason: m.reason })) }) };

        if (play && songs.length) {
          if (!canPlay) {
            parts.push("It can't be started from here: this app isn't allowed to control playback.");
          } else {
            // The player takes at most this many songs in one go
            const toPlay = songs.slice(0, MAX_COLLECTION_SONGS);
            if (toPlay.length < songs.length) parts.push(`Started its first ${toPlay.length} songs.`);
            const { answer, error } = await send(userId, { type: "play", songs: toPlay, mode: "replace", shuffle: shuffleOn ?? undefined });
            if (error) parts.push(`It wasn't started: ${error.content[0].text}`);
            else {
              if (!answer.ok) parts.push(explainProblem(answer));
              parts.push(describeNowPlaying(answer.nowPlaying, { held: HELD.includes(answer.reason) }));
              data.nowPlaying = answer.nowPlaying;
            }
          }
        }
        return result(parts.join(" ") + missingText(missing), data);
      }),
  );

  register(
    "add_to_playlist",
    {
      title: "Add songs to a playlist",
      description:
        "Add songs to the end of one of the listener's playlists (songs already in it are skipped). " +
        "Songs are given like in `play`. To add what's playing now, pass the song id from get_now_playing.",
      inputSchema: {
        playlist: playlistRef,
        items: songItems.min(1).max(MAX_PLAY_ITEMS),
      },
      annotations: { ...libraryChange, openWorldHint: true },
    },
    async ({ playlist, items }) =>
      libraryCall(async () => {
        const { songs, missing } = await resolveItems(items);
        if (!songs.length) {
          return failure(`None of the songs could be found: ${missing.map((m) => `${JSON.stringify(m.item.query ?? m.item.id)} (${m.reason})`).join(", ")}.`);
        }
        const done = await library.addToPlaylist(userId, playlist, songs);
        if (done.added.length) changed({ kind: "playlists", playlistId: done.playlist.id });
        const parts = [
          done.added.length
            ? `Added ${titles(done.added)} to "${done.playlist.title}" (now ${done.playlist.songCount} songs).`
            : `Nothing new was added to "${done.playlist.title}".`,
        ];
        if (done.already.length) parts.push(`Already in it: ${titles(done.already)}.`);
        if (done.failed.length) parts.push(`Couldn't save: ${titles(done.failed)}.`);
        if (done.skipped) parts.push(`${done.skipped} songs didn't fit (playlists hold up to ${library.MAX_PLAYLIST_SONGS}).`);
        return result(parts.join(" ") + missingText(missing), {
          playlist: done.playlist,
          added: done.added,
          alreadyInPlaylist: done.already,
        });
      }),
  );

  register(
    "remove_from_playlist",
    {
      title: "Remove songs from a playlist",
      description:
        "Remove songs from one of the listener's playlists, by song id (from get_playlist) or by a query matched against the playlist's song titles and artists. " +
        "A query that matches several songs removes nothing and lists them, so you can pick by id.",
      inputSchema: {
        playlist: playlistRef,
        items: songItems.min(1).max(MAX_PLAY_ITEMS),
      },
      annotations: libraryRemove,
    },
    async ({ playlist, items }) =>
      libraryCall(async () => {
        const done = await library.removeFromPlaylist(userId, playlist, items);
        if (done.removed.length) changed({ kind: "playlists", playlistId: done.playlist.id });
        const parts = [
          done.removed.length
            ? `Removed ${titles(done.removed)} from "${done.playlist.title}" (${done.playlist.songCount} songs left).`
            : `Nothing was removed from "${done.playlist.title}".`,
        ];
        if (done.notFound.length) parts.push(`Not in the playlist: ${done.notFound.map((q) => JSON.stringify(q)).join(", ")}.`);
        return result(parts.join(" "), done);
      }),
  );

  register(
    "get_playlist",
    {
      title: "Show a playlist",
      description: "The songs in one of the listener's own playlists, in order, with ids for remove_from_playlist or play.",
      inputSchema: { playlist: playlistRef },
      annotations: { ...readOnly, openWorldHint: false },
    },
    async ({ playlist }) =>
      libraryCall(async () => {
        const found = await library.getPlaylist(userId, playlist);
        const songs = found.songs.slice(0, MAX_COLLECTION_SONGS * 5).map(brief);
        const head = `"${found.playlist.title}" (id ${found.playlist.id}) has ${songs.length} song${songs.length === 1 ? "" : "s"}.`;
        return result(songs.length ? `${head}\n${JSON.stringify(songs)}` : head, { playlist: found.playlist, songs });
      }),
  );

  register(
    "move_in_playlist",
    {
      title: "Move a song in a playlist",
      description:
        "Move one song to another position in one of the listener's playlists (1 = first). " +
        "Give the song by id (from get_playlist) or a query matched against the playlist's songs; to reorder several, call this once per song, top to bottom.",
      inputSchema: {
        playlist: playlistRef,
        item: songItem,
        position: z.number().int().min(1).describe("Where the song should end up: 1 for the top; past the end means last."),
      },
      annotations: { ...libraryChange, idempotentHint: true },
    },
    async ({ playlist, item, position }) =>
      libraryCall(async () => {
        const done = await library.moveInPlaylist(userId, playlist, item, position);
        changed({ kind: "playlists", playlistId: done.playlist.id });
        return result(`Moved "${done.moved}" to position ${done.position} in "${done.playlist.title}".`, done);
      }),
  );

  register(
    "update_playlist",
    {
      title: "Rename a playlist",
      description: "Rename one of the listener's playlists and/or change its description.",
      inputSchema: {
        playlist: playlistRef,
        title: z.string().min(1).max(100).nullish().describe("The new name; leave out to keep it."),
        description: z.string().max(300).nullish().describe("The new description; an empty string clears it; leave out to keep it."),
      },
      annotations: { ...libraryChange, idempotentHint: true },
    },
    async ({ playlist, title, description }) =>
      libraryCall(async () => {
        if (title == null && description == null) return failure("Give a new title or description.");
        const done = await library.updatePlaylist(userId, playlist, { title, description });
        changed({ kind: "playlists", playlistId: done.playlist.id });
        return result(`Updated the playlist "${done.playlist.title}".`, done);
      }),
  );

  register(
    "delete_playlist",
    {
      title: "Delete a playlist",
      description:
        "Permanently delete one of the listener's playlists (the songs themselves stay in XMusic). Only do this when the listener clearly asked for it.",
      inputSchema: { playlist: playlistRef },
      annotations: libraryRemove,
    },
    async ({ playlist }) =>
      libraryCall(async () => {
        const done = await library.deletePlaylist(userId, playlist);
        changed({ kind: "playlists", playlistId: done.playlist.id, deleted: true });
        return result(`Deleted the playlist "${done.playlist.title}" (${done.playlist.songCount} songs).`, done);
      }),
  );

  register(
    "like_songs",
    {
      title: "Like songs",
      description:
        "Add songs to the listener's liked songs. Songs are given like in `play`; to like what's playing now, pass the song id from get_now_playing.",
      inputSchema: { items: songItems.min(1).max(MAX_PLAY_ITEMS) },
      annotations: { ...libraryChange, idempotentHint: true, openWorldHint: true },
    },
    async ({ items }) =>
      libraryCall(async () => {
        const { songs, missing } = await resolveItems(items);
        if (!songs.length) return failure(`None of the songs could be found.${missingText(missing)}`);
        const done = await library.likeSongs(userId, songs);
        if (done.liked.length) changed({ kind: "likes" });
        const parts = [done.liked.length ? `Liked ${titles(done.liked)}.` : "Nothing was liked."];
        if (done.failed.length) parts.push(`Couldn't save: ${titles(done.failed)}.`);
        return result(parts.join(" ") + missingText(missing), done);
      }),
  );

  register(
    "unlike_songs",
    {
      title: "Unlike songs",
      description:
        "Remove songs from the listener's liked songs, by id (from list_my_library) or by a query matched against the liked songs' titles and artists.",
      inputSchema: { items: songItems.min(1).max(MAX_PLAY_ITEMS) },
      annotations: libraryRemove,
    },
    async ({ items }) =>
      libraryCall(async () => {
        const done = await library.unlikeSongs(userId, items);
        if (done.unliked.length) changed({ kind: "likes" });
        const parts = [done.unliked.length ? `Removed ${titles(done.unliked)} from liked songs.` : "Nothing was unliked."];
        if (done.notFound.length) parts.push(`Not in liked songs: ${done.notFound.map((q) => JSON.stringify(q)).join(", ")}.`);
        return result(parts.join(" "), done);
      }),
  );
}

module.exports = { registerTools };
