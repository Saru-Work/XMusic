import { useState, type FormEvent } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useNavigate } from "react-router-dom";
import type { AppDispatch, RootState } from "../../store/store";
import { showToast } from "../../reducers/toastSlice";
import { api, errorMessage, LIBRARY_CHANGED, type LibraryChange } from "@/lib/api";
import { isYouTubeResult } from "@/lib/youtube";
import { plural } from "@/lib/format";
import Modal from "../forms/Modal";
import { FormError, primaryButton, secondaryButton, textInput } from "../States";

/** "Queue · 30 Nov" */
function defaultTitle() {
  const date = new Date().toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return `Queue · ${date}`;
}

/** Saves the whole play queue, in its current order, as a new playlist */
const SaveQueueButton = () => {
  const dispatch = useDispatch<AppDispatch>();
  const navigate = useNavigate();
  const user = useSelector((s: RootState) => s.user.user);
  const queue = useSelector((s: RootState) => s.song.queue);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!user || queue.length === 0) return null;

  async function save(e: FormEvent) {
    e.preventDefault();
    const name = title.trim();
    if (!name) return setError("Give the playlist a name.");
    setSaving(true);
    setError(null);
    try {
      const { playlist, skipped } = await api<{ playlist: { _id: string }; skipped: number }>(
        "/playlist/create",
        {
          method: "POST",
          json: {
            title: name,
            songs: queue.map((song) =>
              // YouTube search results aren't saved yet: the server stores them
              isYouTubeResult(song)
                ? { videoId: song.youtubeId, duration: song.duration }
                : { songId: song._id },
            ),
          },
        },
      );
      const detail: LibraryChange = { kind: "playlists" };
      window.dispatchEvent(new CustomEvent(LIBRARY_CHANGED, { detail }));
      const saved = queue.length - skipped;
      dispatch(
        showToast(
          `Saved ${plural(saved, "song")} to “${name}”${skipped ? ` (${skipped} couldn't be saved)` : ""}`,
        ),
      );
      setOpen(false);
      navigate(`/playlist/${playlist._id}`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <button
        className="cursor-pointer rounded-full px-2 py-0.5 text-xs text-gray-300 hover:bg-white/10 hover:text-white"
        onClick={() => {
          setTitle(defaultTitle());
          setError(null);
          setOpen(true);
        }}
        title="Save the queue as a new playlist"
      >
        Save
      </button>
      <Modal title="Save queue as playlist" open={open} onClose={() => setOpen(false)}>
        <form onSubmit={save} className="space-y-4">
          <label className="block space-y-1.5 text-sm text-white">
            <span>Playlist name</span>
            <input
              className={textInput}
              value={title}
              maxLength={100}
              autoFocus
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <p className="text-sm text-gray-400">
            {plural(queue.length, "song")}, in the order they're queued.
          </p>
          <FormError message={error} />
          <div className="flex justify-end gap-2">
            <button type="button" className={secondaryButton} onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="submit" className={primaryButton} disabled={saving}>
              {saving ? "Saving…" : "Save playlist"}
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
};

export default SaveQueueButton;
