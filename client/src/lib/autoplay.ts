import { store } from "../store/store";
import { addAutoplay } from "../reducers/songSlice";
import type { SongType } from "../types/song";
import { api } from "./api";

// Song radio: when the last song in the queue starts, ask the server for
// similar songs and add them after it, so the music doesn't stop. Asking at
// the start (not the end) of that song lets the next one begin on time, even
// in a background tab.

/** How many of the last songs the radio is based on */
const SEEDS = 5;

/** The key the server uses for a song: its id, or "yt:<videoId>" */
function keyOf(song: SongType) {
  if (song._id.startsWith("yt:")) return song._id;
  return song.source === "youtube" && song.youtubeId && !song.artist ? `yt:${song.youtubeId}` : song._id;
}

/** Starts watching the player; returns a function that stops it */
export function startAutoplay() {
  // The last song we asked for radio after (song id + queue length)
  let asked: string | null = null;

  const unsubscribe = store.subscribe(() => {
    const { song, queue, index, isPlaying, autoplay, repeat } = store.getState().song;
    if (!song || !isPlaying || !autoplay || repeat !== "off") return;
    if (index !== queue.length - 1) return;
    const request = `${song._id}:${queue.length}`;
    if (asked === request) return;
    asked = request;

    const { history } = store.getState().song;
    const exclude = [...new Set([...queue, ...history].map(keyOf))];
    api<{ songs: SongType[] }>("/radio", {
      method: "POST",
      json: { seeds: queue.slice(Math.max(0, index + 1 - SEEDS), index + 1), exclude },
    })
      .then(({ songs }) => {
        const now = store.getState().song;
        // Only if this is still the last song and autoplay is still wanted
        if (!songs.length || !now.autoplay || now.song?._id !== song._id) return;
        if (now.index !== now.queue.length - 1) return;
        store.dispatch(addAutoplay(songs));
      })
      .catch(() => {
        // No radio this time: the queue just ends, as without autoplay
      });
  });
  return unsubscribe;
}
