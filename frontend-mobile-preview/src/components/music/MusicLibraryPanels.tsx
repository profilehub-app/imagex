import React, { useState } from 'react';
import {
  Heart,
  ListMusic,
  WifiOff,
  Play,
  Plus,
  Trash2,
  ArrowUp,
  ArrowDown,
  Download,
  Pencil,
  Check,
} from 'lucide-react';
import { useMusicStore } from '../../store/useMusicStore';
import { getAudioBlob } from '../../services/musicOfflineDb';
import { exportTrackBlob } from '../../services/musicApi';
import { MusicTelemetryBadge } from './MusicTelemetryBadge';

interface MusicLibraryPanelsProps {
  labels: Record<string, string>;
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const MusicLibraryPanels: React.FC<MusicLibraryPanelsProps> = ({ labels }) => {
  const {
    recordings,
    likedTracks,
    playlists,
    offlineIndex,
    preferredQuality,
    createPlaylist,
    renamePlaylist,
    deletePlaylist,
    removeFromPlaylist,
    reorderPlaylist,
    removeOffline,
    playRecording,
  } = useMusicStore();

  const [activeTab, setActiveTab] = useState<'liked' | 'playlists' | 'offline'>('offline');
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [exportingId, setExportingId] = useState<string | null>(null);

  const likedList = Object.values(likedTracks).sort((a, b) => b.liked_at - a.liked_at);
  const offlineList = Object.values(offlineIndex).sort((a, b) => b.saved_at - a.saved_at);
  const activePlaylist = playlists.find((p) => p.playlist_id === selectedPlaylistId) || playlists[0] || null;

  const handleCreatePlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newPlaylistName.trim();
    if (!trimmed) return;
    const created = await createPlaylist(trimmed);
    setNewPlaylistName('');
    setSelectedPlaylistId(created.playlist_id);
  };

  const handleExportOfflineOrBackend = async (recordingId: string) => {
    setExportingId(recordingId);
    try {
      const off = offlineIndex[recordingId];
      const rec = recordings[recordingId];
      if (off && off.quality_profile === preferredQuality) {
        const stored = await getAudioBlob(off.blob_key);
        if (stored?.blob) {
          const ext = stored.mime_type === 'audio/mp4' ? '.m4a' : stored.mime_type === 'audio/ogg' ? '.opus' : '.mp3';
          const safe = (rec?.title || 'track').replace(/[^\w .-]/g, '_');
          triggerBrowserDownload(stored.blob, `${safe}${ext}`);
          return;
        }
      }
      if (rec?.track_id) {
        const exported = await exportTrackBlob({
          track_id: rec.track_id,
          quality: preferredQuality,
          recording_id: rec.recording_id,
          release_id: off?.release_id ?? null,
        });
        triggerBrowserDownload(exported.blob, exported.filename);
      }
    } catch {
      // Errors handled gracefully without disrupting offline library
    } finally {
      setExportingId(null);
    }
  };

  return (
    <section className="rounded-2xl bg-slate-900/60 border border-white/10 backdrop-blur-md overflow-hidden">
      {/* Section Tabs */}
      <div className="flex flex-wrap items-center gap-1 border-b border-white/10 px-4 pt-3">
        {(
          [
            { id: 'offline', label: labels.tabOffline || 'Offline', count: offlineList.length, icon: WifiOff },
            { id: 'liked', label: labels.tabLiked || 'Liked', count: likedList.length, icon: Heart },
            { id: 'playlists', label: labels.tabPlaylists || 'Playlists', count: playlists.length, icon: ListMusic },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors ${
                active
                  ? 'border-brand-500 text-white'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              <Icon size={14} />
              <span>{tab.label}</span>
              <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-[10px] tabular-nums">
                {tab.count}
              </span>
            </button>
          );
        })}
      </div>

      <div className="p-4 sm:p-5">
        {/* OFFLINE TAB */}
        {activeTab === 'offline' && (
          <div className="space-y-2.5">
            {offlineList.length === 0 ? (
              <p className="text-sm text-slate-400 py-6 text-center">
                {labels.emptyOffline || 'No tracks saved offline on this device yet.'}
              </p>
            ) : (
              offlineList.map((item) => {
                const rec = recordings[item.recording_id];
                const title = rec
                  ? rec.version_tag
                    ? `${rec.title} (${rec.version_tag})`
                    : rec.title
                  : item.recording_id;
                const artist = rec ? rec.track_artists.join(', ') : '';
                return (
                  <div
                    key={item.recording_id}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl bg-slate-950/60 border border-white/10 p-3 hover:border-white/20 transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <button
                        type="button"
                        onClick={() =>
                          playRecording(
                            item.recording_id,
                            offlineList.map((x) => x.recording_id),
                            item.telemetry,
                          )
                        }
                        aria-label={labels.play || 'Play'}
                        className="w-9 h-9 rounded-full bg-brand-600 hover:bg-brand-500 text-white flex items-center justify-center shrink-0 transition-colors"
                      >
                        <Play size={15} className="ml-0.5" />
                      </button>
                      <div className="min-w-0 space-y-1">
                        <p className="text-sm font-semibold text-white truncate">{title}</p>
                        {artist && <p className="text-xs text-slate-400 truncate">{artist}</p>}
                        <MusicTelemetryBadge telemetry={item.telemetry} labels={labels} compact />
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={exportingId === item.recording_id}
                        onClick={() => handleExportOfflineOrBackend(item.recording_id)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-white/10 hover:bg-white/15 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors"
                      >
                        <Download size={13} />
                        {labels.exportFile || 'Export'}
                      </button>
                      <button
                        type="button"
                        onClick={() => removeOffline(item.recording_id)}
                        title={labels.removeOffline || 'Remove offline copy'}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* LIKED TAB */}
        {activeTab === 'liked' && (
          <div className="space-y-2">
            {likedList.length === 0 ? (
              <p className="text-sm text-slate-400 py-6 text-center">
                {labels.emptyLiked || 'No liked tracks yet.'}
              </p>
            ) : (
              likedList.map((like) => {
                const isOff = Boolean(offlineIndex[like.recording_id]);
                return (
                  <div
                    key={like.recording_id}
                    className="flex items-center justify-between gap-3 rounded-xl bg-slate-950/60 border border-white/10 px-3 py-2.5"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <button
                        type="button"
                        onClick={() =>
                          playRecording(
                            like.recording_id,
                            likedList.map((x) => x.recording_id),
                          )
                        }
                        className="w-8 h-8 rounded-full bg-white/10 hover:bg-brand-600 text-white flex items-center justify-center shrink-0 transition-colors"
                      >
                        <Play size={14} className="ml-0.5" />
                      </button>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-white truncate">{like.snapshot_title}</p>
                        <p className="text-xs text-slate-400 truncate">{like.snapshot_artist}</p>
                      </div>
                    </div>
                    {isOff && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 border border-emerald-400/30 px-2 py-0.5 text-[11px] text-emerald-300 shrink-0">
                        <WifiOff size={10} />
                        {labels.badgeOffline || 'Offline'}
                      </span>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* PLAYLISTS TAB */}
        {activeTab === 'playlists' && (
          <div className="space-y-4">
            <form onSubmit={handleCreatePlaylist} className="flex gap-2">
              <input
                value={newPlaylistName}
                onChange={(e) => setNewPlaylistName(e.target.value)}
                placeholder={labels.newPlaylistPlaceholder || 'New playlist name...'}
                className="flex-1 rounded-xl bg-slate-950 border border-white/10 px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-brand-500"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 rounded-xl bg-brand-600 hover:bg-brand-500 px-4 py-2 text-xs font-semibold text-white transition-colors"
              >
                <Plus size={14} />
                {labels.createPlaylist || 'Create'}
              </button>
            </form>

            {playlists.length === 0 ? (
              <p className="text-sm text-slate-400 py-4 text-center">
                {labels.emptyPlaylists || 'Create your first offline-ready music playlist.'}
              </p>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                <div className="space-y-2">
                  {playlists.map((pl) => {
                    const selected = activePlaylist?.playlist_id === pl.playlist_id;
                    return (
                      <div
                        key={pl.playlist_id}
                        className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 cursor-pointer transition-colors ${
                          selected
                            ? 'bg-brand-600/20 border-brand-500/50 text-white'
                            : 'bg-slate-950/60 border-white/10 text-slate-300 hover:border-white/20'
                        }`}
                        onClick={() => setSelectedPlaylistId(pl.playlist_id)}
                      >
                        <div className="min-w-0 flex-1">
                          {renamingId === pl.playlist_id ? (
                            <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                              <input
                                value={renameValue}
                                onChange={(e) => setRenameValue(e.target.value)}
                                className="w-full rounded-lg bg-slate-900 border border-white/20 px-2 py-1 text-xs text-white"
                              />
                              <button
                                type="button"
                                onClick={async () => {
                                  if (renameValue.trim()) {
                                    await renamePlaylist(pl.playlist_id, renameValue.trim());
                                  }
                                  setRenamingId(null);
                                }}
                                className="p-1 rounded bg-emerald-600 text-white"
                              >
                                <Check size={12} />
                              </button>
                            </div>
                          ) : (
                            <>
                              <p className="text-sm font-semibold truncate">{pl.name}</p>
                              <p className="text-[11px] text-slate-400">
                                {pl.entries.length} {labels.tracksUnit || 'tracks'}
                              </p>
                            </>
                          )}
                        </div>
                        <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            onClick={() => {
                              setRenamingId(pl.playlist_id);
                              setRenameValue(pl.name);
                            }}
                            aria-label={labels.renamePlaylist || 'Rename'}
                            className="p-1 rounded text-slate-400 hover:text-white"
                          >
                            <Pencil size={13} />
                          </button>
                          <button
                            type="button"
                            onClick={() => deletePlaylist(pl.playlist_id)}
                            aria-label={labels.deletePlaylist || 'Delete'}
                            className="p-1 rounded text-slate-400 hover:text-rose-400"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Selected Playlist Entries with Reorder */}
                <div className="lg:col-span-2 rounded-xl bg-slate-950/60 border border-white/10 p-3 space-y-2">
                  {activePlaylist ? (
                    activePlaylist.entries.length === 0 ? (
                      <p className="text-xs text-slate-400 py-6 text-center">
                        {labels.emptyPlaylistEntries || 'No tracks in this playlist yet.'}
                      </p>
                    ) : (
                      activePlaylist.entries.map((entry, idx) => {
                        const rec = recordings[entry.recording_id];
                        const isOff = Boolean(offlineIndex[entry.recording_id]);
                        return (
                          <div
                            key={entry.entry_id}
                            className="flex items-center justify-between gap-2 rounded-lg bg-slate-900/70 border border-white/5 px-3 py-2"
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <span className="text-xs tabular-nums text-slate-500 w-5 text-right">
                                {entry.playlist_position}
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  playRecording(
                                    entry.recording_id,
                                    activePlaylist.entries.map((e) => e.recording_id),
                                  )
                                }
                                className="p-1.5 rounded-full bg-white/10 hover:bg-brand-600 text-white"
                              >
                                <Play size={12} className="ml-0.5" />
                              </button>
                              <div className="min-w-0">
                                <p className="text-sm font-medium text-white truncate">
                                  {rec ? rec.title : entry.recording_id}
                                </p>
                                {rec && (
                                  <p className="text-xs text-slate-400 truncate">
                                    {rec.track_artists.join(', ')}
                                  </p>
                                )}
                              </div>
                            </div>

                            <div className="flex items-center gap-1 shrink-0">
                              {isOff && <WifiOff size={12} className="text-emerald-400 mr-1" />}
                              <button
                                type="button"
                                disabled={idx === 0}
                                onClick={() => reorderPlaylist(activePlaylist.playlist_id, idx, idx - 1)}
                                aria-label={labels.moveUp || 'Move up'}
                                className="p-1 rounded text-slate-400 hover:text-white disabled:opacity-30"
                              >
                                <ArrowUp size={13} />
                              </button>
                              <button
                                type="button"
                                disabled={idx === activePlaylist.entries.length - 1}
                                onClick={() => reorderPlaylist(activePlaylist.playlist_id, idx, idx + 1)}
                                aria-label={labels.moveDown || 'Move down'}
                                className="p-1 rounded text-slate-400 hover:text-white disabled:opacity-30"
                              >
                                <ArrowDown size={13} />
                              </button>
                              <button
                                type="button"
                                onClick={() => removeFromPlaylist(activePlaylist.playlist_id, entry.entry_id)}
                                aria-label={labels.remove || 'Remove'}
                                className="p-1 rounded text-slate-400 hover:text-rose-400"
                              >
                                <Trash2 size={13} />
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )
                  ) : null}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
};
