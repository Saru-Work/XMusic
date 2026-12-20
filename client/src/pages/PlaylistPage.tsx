import { useState } from "react";
import type { PlaylistType } from "../types/playlist";
import { useNavigate, useParams } from "react-router-dom";
import { GripVertical, ListMusic, Music, Pencil, Play, Plus, Trash2, X } from "lucide-react";
import Modal from "../components/forms/Modal";
import UpdatePlaylistForm from "../components/forms/UpdatePlaylistForm";
import { useDispatch, useSelector } from "react-redux";
import type { AppDispatch, RootState } from "../store/store";
import AddSongsToPlaylistForm from "../components/forms/AddSongsToPlaylistForm";
import Song from "../components/Song";
import CoverImage from "../components/CoverImage";
import { playQueue } from "../reducers/songSlice";
import { api, ApiError, errorMessage, useApi } from "@/lib/api";
import { useDragReorder } from "@/lib/useDragReorder";
import { cn } from "@/lib/utils";
import { plural } from "@/lib/format";
import {
  EmptyState,
  ErrorState,
  FormError,
  LoadingState,
  iconButton,
  secondaryButton,
} from "../components/States";

const PlaylistPage = () => {
  const { user } = useSelector((s: RootState) => s.user);
  const dispatch = useDispatch<AppDispatch>();
  const navigate = useNavigate();
  const { playlistId } = useParams();
  const [openEdit, setOpenEdit] = useState(false);
  const [openSongAdd, setOpenSongAdd] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const { data, error, loading, reload, setData } = useApi<{
    playlist: PlaylistType;
  }>(`/playlist/get/${playlistId}`, { refreshOn: "playlists" });
  /** Shows the new order at once and saves it; puts the old one back if that fails */
  async function moveSong(from: number, to: number) {
    if (!data) return;
    const before = data.playlist.songs.filter(Boolean);
    const after = [...before];
    const [moved] = after.splice(from, 1);
    after.splice(to, 0, moved);
    setActionError(null);
    setData((d) => ({ playlist: { ...d.playlist, songs: after } }));
    try {
      await api(`/playlist/${data.playlist._id}/order`, {
        method: "PUT",
        json: { songIds: after.map((s) => s._id) },
      });
    } catch (err) {
      setData((d) => ({ playlist: { ...d.playlist, songs: before } }));
      setActionError(errorMessage(err));
      // Changed somewhere else meanwhile: show what it is now
      if (err instanceof ApiError && err.status === 409) reload();
    }
  }

  const reorder = useDragReorder(
    data?.playlist.songs.filter(Boolean).length ?? 0,
    (from, to) => void moveSong(from, to),
  );

  if (loading) return <LoadingState />;
  if (error || !data) {
    return (
      <ErrorState message={error ?? "Playlist not found!"} onRetry={reload} />
    );
  }
  const playlist = data.playlist;
  // Songs whose artist profile was removed come back as null from the API
  const songs = playlist.songs.filter(Boolean);
  const isOwner = Boolean(user?._id && user._id === playlist.user);
  const update = (changes: Partial<PlaylistType>) =>
    setData((d) => ({ playlist: { ...d.playlist, ...changes } }));

  async function removeSong(songId: string) {
    setActionError(null);
    try {
      await api(`/playlist/${playlist._id}/song/${songId}`, {
        method: "DELETE",
      });
      update({ songs: songs.filter((s) => s._id !== songId) });
    } catch (err) {
      setActionError(errorMessage(err));
    }
  }

  async function deletePlaylist() {
    if (!window.confirm(`Delete the playlist "${playlist.title}"?`)) return;
    setActionError(null);
    try {
      await api(`/playlist/${playlist._id}`, { method: "DELETE" });
      navigate("/myPlaylists");
    } catch (err) {
      setActionError(errorMessage(err));
    }
  }

  return (
    <div className="min-h-full text-white">
      <Modal
        title="Add songs"
        open={openSongAdd}
        onClose={() => setOpenSongAdd(false)}
      >
        <AddSongsToPlaylistForm
          playlistId={playlist._id}
          playlistSongs={songs}
          onAdded={(song) => update({ songs: [...songs, song] })}
          onClose={() => setOpenSongAdd(false)}
        />
      </Modal>
      <Modal
        title="Edit playlist"
        open={openEdit}
        onClose={() => setOpenEdit(false)}
      >
        <UpdatePlaylistForm
          playlist={playlist}
          onSaved={update}
          onClose={() => setOpenEdit(false)}
        />
      </Modal>
      <div className="flex flex-col gap-5 bg-linear-to-r from-[rgba(255,255,255,0.2)] to-[rgba(255,255,255,0.05)] p-5 sm:flex-row sm:items-end">
        <CoverImage
          src={playlist.coverImage}
          alt={`${playlist.title} cover`}
          icon={ListMusic}
          className="w-40 shadow-2xl"
        />
        <div className="min-w-0 flex-1">
          <p className="text-xs uppercase tracking-wide text-white/70">
            Playlist
          </p>
          <h1 className="wrap-break-word text-4xl md:text-6xl">
            {playlist.title}
          </h1>
          {playlist.description && (
            <p className="mt-2 text-sm text-white/80">{playlist.description}</p>
          )}
          <p className="mt-2 text-sm text-white/70">
            {plural(songs.length, "track")}
          </p>
        </div>
        <div className="flex items-center gap-1">
          {isOwner && (
            <>
              <button
                className={iconButton}
                onClick={() => setOpenEdit(true)}
                aria-label="Edit playlist"
                title="Edit playlist"
              >
                <Pencil size={18} />
              </button>
              <button
                className={iconButton}
                onClick={deletePlaylist}
                aria-label="Delete playlist"
                title="Delete playlist"
              >
                <Trash2 size={18} />
              </button>
            </>
          )}
          <button
            onClick={() => dispatch(playQueue({ songs }))}
            disabled={songs.length === 0}
            aria-label="Play playlist"
            title={songs.length ? "Play" : "Add songs to play this playlist"}
            className="ml-2 flex h-14 w-14 cursor-pointer items-center justify-center rounded-full bg-linear-to-r from-amber-400 to-amber-700 transition-transform hover:scale-105 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:scale-100"
          >
            <Play fill="white" size={24} className="translate-x-px" />
          </button>
        </div>
      </div>
      <div className="p-5">
        <header className="mb-3 flex items-center justify-between">
          <h2 className="text-lg">Tracks</h2>
          {isOwner && (
            <button
              className={secondaryButton}
              onClick={() => setOpenSongAdd(true)}
            >
              <Plus size={14} /> Add songs
            </button>
          )}
        </header>
        <FormError message={actionError} />
        {songs.length === 0 ? (
          <EmptyState icon={Music} title="This playlist is empty">
            {isOwner && "Use “Add songs” to start filling it."}
          </EmptyState>
        ) : (
          songs.map((song, i) => (
            <div
              key={song._id}
              ref={reorder.rowRef(i)}
              className={cn(
                reorder.dragging === i && "opacity-40",
                reorder.indicator(i) === "before" && "shadow-[inset_0_2px_0_#fbbf24]",
                reorder.indicator(i) === "after" && "shadow-[inset_0_-2px_0_#fbbf24]",
              )}
            >
              <Song
                song={song}
                queue={songs}
                leading={
                  isOwner &&
                  songs.length > 1 && (
                    <button
                      type="button"
                      className="ml-1 cursor-grab touch-none rounded-sm p-1 text-gray-500 opacity-60 hover:text-white group-hover:opacity-100 focus-visible:opacity-100 active:cursor-grabbing"
                      {...reorder.handleProps(i, song.title)}
                    >
                      <GripVertical size={14} />
                    </button>
                  )
                }
                action={
                  isOwner && (
                    <button
                      className={iconButton}
                      onClick={() => removeSong(song._id)}
                      aria-label={`Remove ${song.title} from playlist`}
                      title="Remove from playlist"
                    >
                      <X size={14} />
                    </button>
                  )
                }
              />
            </div>
          ))
        )}
      </div>
    </div>
  );
};

export default PlaylistPage;
