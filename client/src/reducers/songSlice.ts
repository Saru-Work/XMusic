import { createSlice } from "@reduxjs/toolkit";
import type { PayloadAction } from "@reduxjs/toolkit";
import type { SongType } from "../types/song";

export type RepeatMode = "off" | "all" | "one";

export interface PlayerState {
  /** Songs in the order they will play (shuffled when shuffle is on) */
  queue: SongType[];
  /** The list playback was started from, in its original order */
  source: SongType[];
  index: number;
  song: SongType | null;
  isPlaying: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  /** Keep playing similar songs when the queue runs out */
  autoplay: boolean;
  /** Recently played songs, newest first */
  history: SongType[];
}

const HISTORY_KEY = "xmusic:history";
const SESSION_KEY = "xmusic:session";
const HISTORY_LIMIT = 50;

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage unavailable or full: this just won't persist
  }
}

const isSong = (value: unknown): value is SongType =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as SongType)._id === "string" &&
  typeof (value as SongType).title === "string" &&
  typeof (value as SongType).url === "string";

function storedHistory(): SongType[] {
  const saved = readJson<unknown>(HISTORY_KEY);
  return Array.isArray(saved) ? saved.filter(isSong).slice(0, HISTORY_LIMIT) : [];
}

/** The queue from the last visit, so a reload doesn't lose your place */
function storedSession(): Pick<PlayerState, "queue" | "source" | "index" | "song"> {
  const empty = { queue: [], source: [], index: -1, song: null };
  const saved = readJson<{ queue?: unknown; source?: unknown; index?: unknown }>(
    SESSION_KEY,
  );
  if (!saved || !Array.isArray(saved.queue)) return empty;
  const queue = saved.queue.filter(isSong);
  const index = Number(saved.index);
  if (queue.length !== saved.queue.length || !queue[index]) return empty;
  const source = Array.isArray(saved.source) ? saved.source.filter(isSong) : [];
  return {
    queue,
    source: source.length ? source : queue,
    index,
    song: queue[index],
  };
}

/** Called by the store whenever the player state changes */
export function savePlayerSession(state: PlayerState) {
  writeJson(SESSION_KEY, {
    queue: state.queue,
    source: state.source,
    index: state.index,
  });
  writeJson(HISTORY_KEY, state.history);
}

const PREFS_KEY = "xmusic:player";

type Prefs = Pick<PlayerState, "shuffle" | "repeat" | "autoplay">;

function storedPrefs(): Prefs {
  try {
    const prefs = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}");
    return {
      shuffle: prefs.shuffle === true,
      repeat: ["off", "all", "one"].includes(prefs.repeat) ? prefs.repeat : "off",
      // On unless turned off
      autoplay: prefs.autoplay !== false,
    };
  } catch {
    return { shuffle: false, repeat: "off", autoplay: true };
  }
}

export function savePlayerPrefs(state: Prefs) {
  try {
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({ shuffle: state.shuffle, repeat: state.repeat, autoplay: state.autoplay }),
    );
  } catch {
    // Storage unavailable (private mode): the preference just won't persist
  }
}

const initialState: PlayerState = {
  // Restored paused: browsers block autoplay on page load anyway
  ...storedSession(),
  isPlaying: false,
  ...storedPrefs(),
  history: storedHistory(),
};

function select(state: PlayerState, index: number) {
  state.index = index;
  const song = state.queue[index] ?? null;
  state.song = song;
  state.isPlaying = song !== null;
  if (song) {
    state.history = [
      song,
      ...state.history.filter((s) => s._id !== song._id),
    ].slice(0, HISTORY_LIMIT);
  }
}

/** Small seeded PRNG so reducers stay pure: the seed travels in the action */
function seededRandom(seed: number) {
  let a = Math.floor(seed * 2 ** 32) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `first` stays at the front; the rest follow in random order */
function shuffled(songs: SongType[], first: number, seed: number) {
  const random = seededRandom(seed);
  const rest = songs.filter((_, i) => i !== first);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return [songs[first], ...rest];
}

const songSlice = createSlice({
  name: "song",
  initialState,
  reducers: {
    playQueue: {
      reducer(
        state,
        action: PayloadAction<{ songs: SongType[]; index: number; seed: number }>,
      ) {
        const { songs, index, seed } = action.payload;
        state.source = songs;
        if (state.shuffle && songs.length > 1) {
          state.queue = shuffled(songs, index, seed);
          select(state, 0);
        } else {
          state.queue = songs;
          select(state, index);
        }
      },
      prepare(payload: { songs: SongType[]; index?: number }) {
        return {
          payload: {
            songs: payload.songs,
            index: payload.index ?? 0,
            seed: Math.random(),
          },
        };
      },
    },
    /** Next song; wraps to the start when repeat is "all" */
    nextSong(state) {
      if (state.index < state.queue.length - 1) select(state, state.index + 1);
      else if (state.repeat === "all" && state.queue.length > 1) select(state, 0);
    },
    prevSong(state) {
      if (state.index > 0) select(state, state.index - 1);
      else if (state.repeat === "all" && state.queue.length > 1)
        select(state, state.queue.length - 1);
    },
    /** Jump to a song in the queue */
    jumpTo(state, action: PayloadAction<number>) {
      if (state.queue[action.payload]) select(state, action.payload);
    },
    setPlaying(state, action: PayloadAction<boolean>) {
      state.isPlaying = action.payload && state.song !== null;
    },
    toggleShuffle: {
      reducer(state, action: PayloadAction<number>) {
        state.shuffle = !state.shuffle;
        const current = state.song;
        if (!current) return;
        const position = state.source.findIndex((s) => s._id === current._id);
        if (state.shuffle) {
          // Keep playing the current song; shuffle what comes after it
          state.queue = shuffled(state.source, Math.max(position, 0), action.payload);
          state.index = 0;
        } else {
          state.queue = state.source;
          state.index = Math.max(position, 0);
        }
      },
      prepare() {
        return { payload: Math.random() };
      },
    },
    cycleRepeat(state) {
      state.repeat =
        state.repeat === "off" ? "all" : state.repeat === "all" ? "one" : "off";
    },
    /** Put a song right after the current one */
    playNext(state, action: PayloadAction<SongType>) {
      const song = action.payload;
      if (!state.song) {
        state.queue = [song];
        state.source = [song];
        select(state, 0);
        return;
      }
      if (state.song._id === song._id) return;
      const currentId = state.song._id;
      state.queue = state.queue.filter((s) => s._id !== song._id);
      state.index = state.queue.findIndex((s) => s._id === currentId);
      state.queue.splice(state.index + 1, 0, song);
      if (!state.source.some((s) => s._id === song._id)) state.source.push(song);
    },
    /**
     * Add a song to the end of the queue, before any autoplay songs (starts
     * playing if nothing is)
     */
    addToQueue(state, action: PayloadAction<SongType>) {
      const song = action.payload;
      if (!state.song) {
        state.queue = [song];
        state.source = [song];
        select(state, 0);
        return;
      }
      if (state.song._id === song._id) return;
      if (state.queue.some((s) => s._id === song._id && !s.autoplay)) return;
      // Picked by the listener: drop an autoplay copy, play before autoplay songs
      const currentId = state.song._id;
      state.queue = state.queue.filter((s) => s._id !== song._id);
      state.source = state.source.filter((s) => s._id !== song._id);
      state.index = state.queue.findIndex((s) => s._id === currentId);
      const firstAutoplay = state.queue.findIndex((s, i) => i > state.index && s.autoplay);
      if (firstAutoplay === -1) state.queue.push(song);
      else state.queue.splice(firstAutoplay, 0, song);
      if (!state.source.some((s) => s._id === song._id)) state.source.push(song);
    },
    /** Remove an upcoming or earlier song (not the one that is playing) */
    removeFromQueue(state, action: PayloadAction<number>) {
      const position = action.payload;
      const removed = state.queue[position];
      if (!removed || position === state.index) return;
      state.queue.splice(position, 1);
      state.source = state.source.filter((s) => s._id !== removed._id);
      if (position < state.index) state.index -= 1;
    },
    /**
     * Move the song at `from` to `to` (queue positions). The current song
     * keeps playing; when shuffle is off the new order is also the order to
     * go back to. Autoplay songs stay at the end: one moved above songs the
     * listener picked becomes one of theirs.
     */
    moveInQueue(state, action: PayloadAction<{ from: number; to: number }>) {
      const { from, to } = action.payload;
      if (!state.queue[from] || !state.queue[to] || from === to) return;
      const currentId = state.song?._id;
      const queue = [...state.queue];
      const [moved] = queue.splice(from, 1);
      queue.splice(to, 0, moved);
      // Anything followed by a picked song isn't autoplay any more
      let picked = false;
      for (let i = queue.length - 1; i >= 0; i--) {
        if (!queue[i].autoplay) picked = true;
        else if (picked) queue[i] = { ...queue[i], autoplay: false };
      }
      state.queue = queue;
      state.index = queue.findIndex((s) => s._id === currentId);
      if (!state.shuffle) state.source = [...queue];
    },
    /** Drop everything after the current song */
    clearUpcoming(state) {
      const upcoming = new Set(
        state.queue.slice(state.index + 1).map((s) => s._id),
      );
      state.queue = state.queue.slice(0, state.index + 1);
      state.source = state.source.filter((s) => !upcoming.has(s._id));
    },
    toggleAutoplay(state) {
      state.autoplay = !state.autoplay;
      // Turning it off takes back the songs it added
      if (!state.autoplay) {
        state.queue = state.queue.filter((s, i) => !s.autoplay || i <= state.index);
        state.source = state.source.filter((s) => !s.autoplay || s._id === state.song?._id);
      }
    },
    /** Songs from song radio, after everything else in the queue */
    addAutoplay(state, action: PayloadAction<SongType[]>) {
      const known = new Set(state.queue.map((s) => s._id));
      const songs = action.payload
        .filter((s) => !known.has(s._id))
        .map((s) => ({ ...s, autoplay: true }));
      state.queue.push(...songs);
      state.source.push(...songs);
    },
    clearHistory(state) {
      state.history = [];
    },
    removeSong(state) {
      state.queue = [];
      state.source = [];
      select(state, -1);
    },
  },
});

export const {
  playQueue,
  nextSong,
  prevSong,
  jumpTo,
  setPlaying,
  toggleShuffle,
  cycleRepeat,
  playNext,
  addToQueue,
  removeFromQueue,
  clearUpcoming,
  clearHistory,
  removeSong,
  toggleAutoplay,
  addAutoplay,
  moveInQueue,
} = songSlice.actions;
export default songSlice.reducer;
