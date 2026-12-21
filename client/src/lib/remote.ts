import { io, type Socket } from "socket.io-client";
import { store } from "../store/store";
import {
  addToQueue,
  clearUpcoming,
  cycleRepeat,
  jumpTo,
  moveInQueue,
  nextSong,
  playNext,
  playQueue,
  prevSong,
  removeFromQueue,
  setPlaying,
  toggleAutoplay,
  toggleShuffle,
  type PlayerState,
  type RepeatMode,
} from "../reducers/songSlice";
import { showToast } from "../reducers/toastSlice";
import { removeUser } from "../reducers/userReducer";
import { setLikes } from "../reducers/likesSlice";
import type { SongType } from "../types/song";
import { api, API_URL, ApiError, LIBRARY_CHANGED, type LibraryChange } from "./api";
import { audioIsPlaying, getSessionControls, SPEEDS, type SleepTimer } from "./playback";
import { prepareYouTubePlayer, youtubeIsPlaying } from "./youtubePlayer";

/**
 * Remote control: the server (and later ChatGPT, through the MCP server) can
 * tell this tab what to play. Commands become the same Redux actions a click
 * would dispatch, so the player behaves exactly as if you'd done it yourself.
 */

type PlayCommand = {
  type: "play";
  from: string;
  songs: SongType[];
  mode: "replace" | "next" | "append";
  shuffle?: boolean;
};
type ControlCommand = {
  type: "control";
  from: string;
  action:
    | "pause"
    | "resume"
    | "toggle"
    | "next"
    | "previous"
    | "shuffle"
    | "repeat"
    | "autoplay"
    | "speed"
    | "sleep"
    | "seek";
  value?: boolean | RepeatMode | number | "off" | "end";
};
type QueueCommand = {
  type: "queue";
  from: string;
  action: "list" | "move" | "remove" | "clear" | "jump";
  songId?: string;
  /** 0-based position to move `songId` to */
  to?: number;
  songIds?: string[];
};
type Command = PlayCommand | ControlCommand | QueueCommand;

export interface QueueEntry {
  id: string;
  title: string;
  artist: string | null;
  duration: number;
  source: string;
  /** Added by autoplay (song radio), not picked by the listener */
  autoplay: boolean;
}

/** The whole queue, for queue commands */
export interface QueueSnapshot {
  songs: QueueEntry[];
  /** 0-based position of the current song, -1 when nothing is loaded */
  index: number;
}

type Answer = {
  ok: boolean;
  /** Why it didn't (fully) work, for the caller to explain */
  reason?:
    | "autoplay_blocked"
    | "waiting_for_tab"
    | "nothing_loaded"
    | "end_of_queue"
    | "not_in_queue"
    | "playback_failed"
    | "error";
  message?: string;
  nowPlaying: NowPlaying;
  /** Answers to queue commands carry the queue as it is afterwards */
  queue?: QueueSnapshot;
};

export interface NowPlaying {
  song: { id: string; title: string; artist: string | null; source: string; duration: number } | null;
  isPlaying: boolean;
  /** 1-based position in the queue */
  position: number;
  queueLength: number;
  upNext: string[];
  shuffle: boolean;
  repeat: RepeatMode;
  autoplay: boolean;
}

/**
 * When to check that playback really started (ms between checks). Only a
 * few, and short: a hidden tab's timers are slowed down, and the server
 * waits for this answer.
 */
const START_CHECKS_MS = [1000, 1000, 1500];

const player = () => store.getState().song;

function artistName(song: SongType) {
  if (song.artist && typeof song.artist === "object") return song.artist.title;
  return song.channel ?? null;
}

export function nowPlaying(state: PlayerState = player()): NowPlaying {
  const { song, queue, index } = state;
  return {
    song: song && {
      id: song._id,
      title: song.title,
      artist: artistName(song),
      source: song.source ?? "upload",
      duration: song.duration,
    },
    isPlaying: state.isPlaying,
    position: song ? index + 1 : 0,
    queueLength: queue.length,
    upNext: queue.slice(index + 1, index + 6).map((s) => s.title),
    shuffle: state.shuffle,
    repeat: state.repeat,
    autoplay: state.autoplay,
  };
}

/** Longest queue sent back to the server */
const MAX_QUEUE_REPORT = 300;

export function queueSnapshot(state: PlayerState = player()): QueueSnapshot {
  return {
    songs: state.queue.slice(0, MAX_QUEUE_REPORT).map((song) => ({
      id: song._id,
      title: song.title,
      artist: artistName(song),
      duration: song.duration,
      source: song.source ?? "upload",
      autoplay: song.autoplay === true,
    })),
    index: state.song ? state.index : -1,
  };
}

/** Browsers only let a page play audio after you've clicked or typed in it */
function canAutoplay() {
  return navigator.userActivation?.hasBeenActive ?? true;
}

function deviceLabel() {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const os = /Mac OS X/.test(ua)
    ? "Mac"
    : /Windows/.test(ua)
      ? "Windows"
      : /Android/.test(ua)
        ? "Android"
        : /iPhone|iPad/.test(ua)
          ? "iOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  return os ? `${browser} on ${os}` : browser;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let playOnInteraction = false;
let interactionListening = false;

/**
 * Autoplay was blocked: start playing on the next click or key press
 * anywhere in the tab (that interaction is what unlocks audio).
 */
export function startOnFirstInteraction() {
  playOnInteraction = true;
  if (interactionListening) return;
  interactionListening = true;
  const onInteraction = () => {
    window.removeEventListener("click", onInteraction, true);
    window.removeEventListener("keydown", onInteraction, true);
    interactionListening = false;
    // Let the click reach its own handlers first: if it was the play button,
    // the player is already playing and there's nothing to do
    setTimeout(() => {
      const state = player();
      if (playOnInteraction && state.song && !state.isPlaying) store.dispatch(setPlaying(true));
      playOnInteraction = false;
    }, 0);
  };
  window.addEventListener("click", onInteraction, true);
  window.addEventListener("keydown", onInteraction, true);
}

/** Once the player was asked to play, check it actually is playing */
async function confirmPlaying(): Promise<Answer> {
  if (!canAutoplay()) {
    // play() would be rejected; load the songs paused and start on one click
    store.dispatch(setPlaying(false));
    startOnFirstInteraction();
    store.dispatch(showToast("Click anywhere to start playing"));
    return {
      ok: false,
      reason: "autoplay_blocked",
      message: "The songs are loaded. Click anywhere in the XMusic tab once and they'll start playing.",
      nowPlaying: nowPlaying(),
    };
  }
  playOnInteraction = false;
  // The player state says "playing" as soon as it was asked to; check the
  // audio really started (YouTube needs a moment to buffer)
  for (const ms of START_CHECKS_MS) {
    await wait(ms);
    const state = player();
    if (!state.isPlaying) break;
    if (reallyPlaying(state)) return { ok: true, nowPlaying: nowPlaying(state) };
  }
  const state = player();
  if (!state.isPlaying) {
    return {
      ok: false,
      reason: "playback_failed",
      message: "The player couldn't start this song.",
      nowPlaying: nowPlaying(state),
    };
  }
  if (document.hidden) {
    // The browser holds it until the tab is shown; the player then starts by itself
    return {
      ok: false,
      reason: "waiting_for_tab",
      message:
        "The songs are loaded, but the browser is holding playback while the XMusic tab is in the background. It starts by itself as soon as the listener switches to the XMusic tab.",
      nowPlaying: nowPlaying(state),
    };
  }
  // Visible and still loading (slow connection): it'll start on its own
  return { ok: true, nowPlaying: nowPlaying(state) };
}

function reallyPlaying(state: PlayerState) {
  if (!state.song) return false;
  return state.song.source === "youtube" ? youtubeIsPlaying() : audioIsPlaying();
}

function setShuffle(on: boolean) {
  if (player().shuffle !== on) store.dispatch(toggleShuffle());
}

function setRepeat(mode: RepeatMode) {
  for (let i = 0; i < 3 && player().repeat !== mode; i++) store.dispatch(cycleRepeat());
}

async function runPlay(command: PlayCommand): Promise<Answer> {
  const { songs, mode, shuffle } = command;
  // Nothing playing yet: adding to the queue is the same as starting fresh
  const replace = mode === "replace" || !player().song;

  if (replace) {
    // Set shuffle first so playQueue shuffles the new list
    if (shuffle !== undefined) setShuffle(shuffle);
    store.dispatch(playQueue({ songs, index: 0 }));
    store.dispatch(
      showToast(`${command.from}: playing "${songs[0].title}"${songs.length > 1 ? ` + ${songs.length - 1} more` : ""}`),
    );
    return confirmPlaying();
  }

  if (mode === "next") {
    // Each playNext goes right after the current song, so insert in reverse
    for (const song of [...songs].reverse()) store.dispatch(playNext(song));
  } else {
    for (const song of songs) store.dispatch(addToQueue(song));
  }
  store.dispatch(
    showToast(
      `${command.from}: ${songs.length === 1 ? `"${songs[0].title}"` : `${songs.length} songs`} added ${mode === "next" ? "to play next" : "to the queue"}`,
    ),
  );
  return { ok: true, nowPlaying: nowPlaying() };
}

async function runControl(command: ControlCommand): Promise<Answer> {
  const before = player();
  const done = (): Answer => ({ ok: true, nowPlaying: nowPlaying() });
  const nothing = (): Answer => ({
    ok: false,
    reason: "nothing_loaded",
    message: "Nothing is loaded in the player.",
    nowPlaying: nowPlaying(),
  });

  switch (command.action) {
    case "pause":
      playOnInteraction = false; // Don't start on the next click after all
      store.dispatch(setPlaying(false));
      return done();
    case "resume":
      if (!before.song) return nothing();
      store.dispatch(setPlaying(true));
      return confirmPlaying();
    case "toggle":
      if (!before.song) return nothing();
      store.dispatch(setPlaying(!before.isPlaying));
      return before.isPlaying ? done() : confirmPlaying();
    case "next":
    case "previous": {
      if (!before.song) return nothing();
      store.dispatch(command.action === "next" ? nextSong() : prevSong());
      if (player().index === before.index && before.queue.length > 1) {
        return {
          ok: false,
          reason: "end_of_queue",
          message: command.action === "next" ? "This is the last song in the queue." : "This is the first song in the queue.",
          nowPlaying: nowPlaying(),
        };
      }
      return player().isPlaying ? confirmPlaying() : done();
    }
    case "shuffle":
      setShuffle(command.value === true);
      return done();
    case "repeat":
      setRepeat(command.value as RepeatMode);
      return done();
    case "autoplay": {
      const on = command.value === true;
      if (player().autoplay !== on) store.dispatch(toggleAutoplay());
      store.dispatch(showToast(`${command.from}: autoplay ${on ? "on" : "off"}`));
      return done();
    }
    case "speed": {
      const rate = Number(command.value);
      if (!SPEEDS.includes(rate)) {
        return { ok: false, reason: "error", message: "Unsupported playback speed.", nowPlaying: nowPlaying() };
      }
      const controls = getSessionControls();
      if (controls.setRate) {
        controls.setRate(rate);
      } else {
        try {
          localStorage.setItem("xmusic:rate", String(rate));
        } catch {
          // ignore
        }
      }
      store.dispatch(showToast(`${command.from}: playback speed ${rate}×`));
      return done();
    }
    case "sleep": {
      const val = command.value;
      if (!before.song && val !== "off") return nothing();
      const controls = getSessionControls();
      if (!controls.setSleep) return nothing();
      let next: SleepTimer;
      let label: string;
      if (val === "off") {
        next = { kind: "off" };
        label = "sleep timer off";
      } else if (val === "end") {
        next = { kind: "end" };
        label = "sleep timer set for end of song";
      } else {
        const minutes = Number(val);
        next = { kind: "at", time: Date.now() + minutes * 60_000, minutes };
        label = `sleep timer set for ${minutes} min`;
      }
      controls.setSleep(next);
      store.dispatch(showToast(`${command.from}: ${label}`));
      return done();
    }
    case "seek": {
      if (!before.song) return nothing();
      const controls = getSessionControls();
      if (!controls.seek) return nothing();
      const seconds = Math.max(0, Number(command.value) || 0);
      controls.seek(seconds);
      store.dispatch(showToast(`${command.from}: jumped to ${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`));
      return done();
    }
  }
}

async function runQueue(command: QueueCommand): Promise<Answer> {
  const state = player();
  const withQueue = (answer: Answer): Answer => ({ ...answer, queue: queueSnapshot() });
  const done = () => withQueue({ ok: true, nowPlaying: nowPlaying() });
  const position = (id: string | undefined) => state.queue.findIndex((s) => s._id === id);
  const notInQueue = () =>
    withQueue({
      ok: false,
      reason: "not_in_queue",
      message: "That song isn't in the queue any more.",
      nowPlaying: nowPlaying(),
    });
  const toast = (text: string) => store.dispatch(showToast(`${command.from}: ${text}`));

  switch (command.action) {
    case "list":
      return done();
    case "move": {
      const from = position(command.songId);
      if (from === -1) return notInQueue();
      const to = Math.min(command.to ?? from, state.queue.length - 1);
      if (to !== from) {
        store.dispatch(moveInQueue({ from, to }));
        toast(`moved "${state.queue[from].title}" in the queue`);
      }
      return done();
    }
    case "remove": {
      // From the back, so earlier positions stay valid; never the current song
      const positions = (command.songIds ?? [])
        .map(position)
        .filter((i) => i !== -1 && i !== state.index)
        .sort((a, b) => b - a);
      for (const i of positions) store.dispatch(removeFromQueue(i));
      if (positions.length) {
        toast(
          positions.length === 1
            ? `removed "${state.queue[positions[0]].title}" from the queue`
            : `removed ${positions.length} songs from the queue`,
        );
      }
      return done();
    }
    case "clear":
      if (state.queue.length > state.index + 1) {
        store.dispatch(clearUpcoming());
        toast("cleared the upcoming songs");
      }
      return done();
    case "jump": {
      const at = position(command.songId);
      if (at === -1) return notInQueue();
      store.dispatch(jumpTo(at));
      store.dispatch(setPlaying(true));
      toast(`playing "${state.queue[at].title}"`);
      return withQueue(await confirmPlaying());
    }
  }
}

async function run(command: Command): Promise<Answer> {
  try {
    if (command.type === "queue") return await runQueue(command);
    return command.type === "play" ? await runPlay(command) : await runControl(command);
  } catch (err) {
    return {
      ok: false,
      reason: "error",
      message: err instanceof Error ? err.message : "Something went wrong in the player.",
      nowPlaying: nowPlaying(),
    };
  }
}

/**
 * Connects this tab to the server's remote control. Call when a listener
 * logs in; the returned function disconnects (on logout / unmount).
 */
export function startRemote(): () => void {
  const socket: Socket = io(API_URL, { withCredentials: true });
  // Ready before a command arrives while the listener is in another tab
  const stopPreparing = prepareYouTubePlayer();
  // You may have clicked (e.g. the login button) before this started; that
  // counts, otherwise an untouched tab could win over the one you're using
  let lastInteraction = navigator.userActivation?.hasBeenActive ? Date.now() : 0;

  const report = (extra: Record<string, unknown> = {}) =>
    socket.connected && socket.emit("device:state", { canAutoplay: canAutoplay(), ...extra });

  socket.on("connect", () => {
    report({ label: deviceLabel(), lastInteraction, nowPlaying: nowPlaying() });
  });

  socket.on("command", (command: Command, ack: (answer: Answer) => void) => {
    run(command).then(ack);
  });

  // ChatGPT changed a playlist or liked songs: show it without a reload
  socket.on("library:changed", (change: LibraryChange) => {
    if (change?.kind === "likes") {
      api<{ songs: SongType[] }>("/likes")
        .then((data) => store.dispatch(setLikes(data.songs)))
        .catch(() => {});
    }
    window.dispatchEvent(new CustomEvent(LIBRARY_CHANGED, { detail: change }));
  });

  // The server refuses the socket when the login cookie is missing or has
  // expired, and Socket.IO then stops retrying. Check whether the login is
  // really gone: if so, log out here so it shows (and remote control isn't
  // silently dead); otherwise it was a hiccup, so try again.
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  socket.on("connect_error", (err) => {
    if (socket.active) return; // Network trouble: Socket.IO keeps retrying itself
    if (err.message !== "Unauthorized") return;
    api("/profile")
      .then(() => {
        retryTimer = setTimeout(() => socket.connect(), 5000);
      })
      .catch((apiErr) => {
        if (apiErr instanceof ApiError && apiErr.status === 401) {
          // Logging out unmounts this remote (AppLayout), which disconnects it
          store.dispatch(removeUser());
          store.dispatch(showToast("Your login expired. Log in again to keep using XMusic.", "error"));
        } else {
          retryTimer = setTimeout(() => socket.connect(), 5000);
        }
      });
  });

  // The tab you touched last is the one remote commands go to. Report at
  // most every few seconds; the first interaction is sent straight away
  // because it's also what unlocks autoplay.
  let interactionTimer: ReturnType<typeof setTimeout> | null = null;
  const onInteraction = () => {
    const first = lastInteraction === 0;
    lastInteraction = Date.now();
    if (first) return report({ lastInteraction });
    interactionTimer ??= setTimeout(() => {
      interactionTimer = null;
      report({ lastInteraction });
    }, 3000);
  };
  window.addEventListener("pointerdown", onInteraction, true);
  window.addEventListener("keydown", onInteraction, true);

  // Keep the server's "now playing" for this tab current
  let saved = player();
  let stateTimer: ReturnType<typeof setTimeout> | null = null;
  const unsubscribe = store.subscribe(() => {
    const state = player();
    if (
      state.song === saved.song &&
      state.isPlaying === saved.isPlaying &&
      state.queue === saved.queue &&
      state.index === saved.index &&
      state.shuffle === saved.shuffle &&
      state.repeat === saved.repeat
    ) {
      return;
    }
    saved = state;
    if (stateTimer) clearTimeout(stateTimer);
    stateTimer = setTimeout(() => {
      stateTimer = null;
      report({ nowPlaying: nowPlaying() });
    }, 300);
  });

  return () => {
    stopPreparing();
    unsubscribe();
    window.removeEventListener("pointerdown", onInteraction, true);
    window.removeEventListener("keydown", onInteraction, true);
    if (interactionTimer) clearTimeout(interactionTimer);
    if (stateTimer) clearTimeout(stateTimer);
    if (retryTimer) clearTimeout(retryTimer);
    socket.disconnect();
  };
}
