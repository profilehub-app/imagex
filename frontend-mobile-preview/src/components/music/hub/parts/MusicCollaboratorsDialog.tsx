/**
 * Collaborative LAN Playlist Dialog (ACL, Zero-Dep QR SVG Invite & Activity Log — Phase 13 / U9).
 */

import { Check } from 'lucide-react';
import { MusicActionButton } from './MusicActionButton';
import React, { useEffect, useMemo, useState } from 'react';
import { Copy, History, Link2, QrCode, Shield, Trash2, UserPlus, Users } from 'lucide-react';
import type { MusicUserPlaylist } from '../../../../types/musicLab';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { translations } from '../../../../i18n/translations';
import {
  createCollabInviteApi,
  enableCollabPlaylistApi,
  getCollabPlaylistApi,
  removeCollaboratorApi,
  revokeCollabInviteApi,
  type CollabPlaylistState,
} from '../../../../services/musicCollaborationApi';
import { generateQrMatrix } from '../../../../services/musicQrSvg';
import { MusicBottomSheet } from './MusicBottomSheet';

export interface MusicCollaboratorsDialogProps {
  open: boolean;
  playlist: MusicUserPlaylist | null;
  onClose: () => void;
}

const QrMatrixSvg: React.FC<{ text: string; size?: number }> = ({ text, size = 160 }) => {
  const matrix = useMemo(() => generateQrMatrix(text), [text]);
  const n = matrix.length;
  const quiet = 4;
  const viewSize = n + quiet * 2;
  const pathD = useMemo(() => {
    const parts: string[] = [];
    for (let r = 0; r < n; r += 1) {
      for (let c = 0; c < n; c += 1) {
        if (matrix[r][c]) parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
    return parts.join('');
  }, [matrix, n]);

  return (
    <svg
      viewBox={`0 0 ${viewSize} ${viewSize}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      role="img"
      aria-label="QR Code"
      className="rounded-xl bg-white p-1 shadow-md"
    >
      <rect width="100%" height="100%" fill="#ffffff" />
      <path d={pathD} fill="#0f172a" />
    </svg>
  );
};

export const MusicCollaboratorsDialog: React.FC<MusicCollaboratorsDialogProps> = ({
  open,
  playlist,
  onClose,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const ct = t.collab;

  const deviceLabel = useMusicPreferencesStore((s) => s.deviceLabel) || 'IMAGEX Owner';
  const collaborationMeta = useMusicStore((s) => s.collaborationMeta);
  const saveCollaborationMeta = useMusicStore((s) => s.saveCollaborationMeta);

  const [state, setState] = useState<CollabPlaylistState | null>(null);
  const [loading, setLoading] = useState(false);
  const [inviteRole, setInviteRole] = useState<'editor' | 'viewer'>('editor');
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isLocalCollabEnabled = Boolean(
    playlist && collaborationMeta[playlist.playlist_id]?.enabled,
  );

  useEffect(() => {
    if (!open || !playlist) return;
    setErrorMsg(null);
    if (!isLocalCollabEnabled) {
      setState(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    void getCollabPlaylistApi(playlist.playlist_id)
      .then((res) => setState(res))
      .catch(() => setState(null))
      .finally(() => setLoading(false));
  }, [open, playlist, isLocalCollabEnabled]);

  if (!playlist) return null;

  const handleEnable = async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const enabled = await enableCollabPlaylistApi(playlist.playlist_id, {
        owner_name: deviceLabel,
        title: playlist.name,
        description: playlist.description,
        items: playlist.entries.map((e) => ({
          entry_id: e.entry_id,
          recording_id: e.recording_id,
        })),
      });
      setState(enabled);
      await saveCollaborationMeta({
        playlist_id: playlist.playlist_id,
        enabled: true,
        role: 'owner',
        revision: enabled.revision,
        last_synced_at: Date.now(),
      });
    } catch {
      setErrorMsg(t.states.errorDesc);
    } finally {
      setLoading(false);
    }
  };

  const handleCreateInvite = async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      await createCollabInviteApi(playlist.playlist_id, inviteRole, 24);
      const refreshed = await getCollabPlaylistApi(playlist.playlist_id);
      setState(refreshed);
    } catch {
      setErrorMsg(t.states.errorDesc);
    } finally {
      setLoading(false);
    }
  };

  const handleRevoke = async (code: string) => {
    await revokeCollabInviteApi(playlist.playlist_id, code).catch(() => undefined);
    const refreshed = await getCollabPlaylistApi(playlist.playlist_id).catch(() => null);
    if (refreshed) setState(refreshed);
  };

  const handleRemoveMember = async (targetId: string) => {
    const refreshed = await removeCollaboratorApi(playlist.playlist_id, targetId).catch(() => null);
    if (refreshed) setState(refreshed);
  };

  const activeInvite = state?.invites[0] || null;
  const joinUrl =
    activeInvite && typeof window !== 'undefined'
      ? `${window.location.origin}/#/music-lab?screen=playlist&scope=device&id=${encodeURIComponent(playlist.playlist_id)}&invite=${encodeURIComponent(activeInvite.invite_code)}`
      : '';

  return (
    <MusicBottomSheet
      open={open}
      onClose={onClose}
      title={ct.title}
      closeLabel={t.close}
      dragHandleLabel={t.sheet.dragHandle}
      desktopPresentation="dialog"
      desktopMaxWidth={520}
    >
      <div className="space-y-5">
        {!state ? (
          <div className="text-center space-y-3 py-4">
            <Users size={36} className="mx-auto text-[var(--music-accent-strong)]" />
            <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)]">
              {ct.enableHeading}
            </p>
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] max-w-sm mx-auto">
              {ct.enableDesc}
            </p>
            <button
              type="button"
              disabled={loading}
              onClick={() => void handleEnable()}
              className="min-h-[42px] px-5 rounded-full text-xs font-extrabold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center gap-1.5"
            >
              <UserPlus size={15} />
              {ct.enableBtn}
            </button>
          </div>
        ) : (
          <>
            {/* Invite Generator + Zero-Dep SVG QR */}
            <section className="rounded-xl p-3.5 bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border,rgba(148,163,184,0.18))] space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)] inline-flex items-center gap-1.5">
                  <QrCode size={14} className="text-[var(--music-accent-strong)]" />
                  {ct.inviteSectionTitle} (rev #{state.revision})
                </span>
                <div className="flex items-center gap-1.5">
                  <select
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value as 'editor' | 'viewer')}
                    className="h-9 px-2 rounded-lg text-xs bg-[var(--tl-surface,#111827)] border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] text-[var(--tl-text-primary,#f1f5f9)]"
                  >
                    <option value="editor">{ct.roleEditor}</option>
                    <option value="viewer">{ct.roleViewer}</option>
                  </select>
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => void handleCreateInvite()}
                    className="h-9 inline-flex items-center justify-center leading-tight px-3 rounded-lg text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]"
                  >
                    {ct.generateInviteBtn}
                  </button>
                </div>
              </div>

              {activeInvite && (
                <div className="flex flex-col sm:flex-row items-center gap-4 pt-1">
                  <QrMatrixSvg text={joinUrl || activeInvite.invite_code} size={148} />
                  <div className="flex-1 min-w-0 space-y-2 text-center sm:text-left">
                    <p className="text-xs font-mono font-bold text-[var(--music-accent-strong)] break-all">
                      {activeInvite.invite_code}
                    </p>
                    <div className="flex flex-wrap justify-center sm:justify-start gap-2">
                      <MusicActionButton
                        aria-pressed={copiedCode === activeInvite.invite_code}
                        icon={<Copy size={12} />}
                        activeIcon={<Check size={12} className="text-emerald-400" />}
                        iconSize={12}
                        label={copiedCode === activeInvite.invite_code ? ct.copied : ct.copyLink}
                        onClick={() => {
                          void navigator.clipboard?.writeText(joinUrl || activeInvite.invite_code).then(() => {
                            setCopiedCode(activeInvite.invite_code);
                            window.setTimeout(() => setCopiedCode(null), 2000);
                          }).catch(() => {});
                        }}
                        className="h-9 text-xs font-semibold"
                        shellClassName="px-3 border-[var(--tl-border-strong,rgba(148,163,184,0.28))]"
                      />
                      <button
                        type="button"
                        onClick={() => void handleRevoke(activeInvite.invite_code)}
                        className="h-9 inline-flex items-center justify-center leading-tight px-3 rounded-lg text-xs font-semibold border border-rose-500/35 text-rose-400"
                      >
                        {ct.revokeInvite}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </section>

            {/* Collaborators ACL List */}
            <section className="space-y-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)] inline-flex items-center gap-1.5">
                <Shield size={13} />
                {ct.membersTitle} ({state.collaborators.length})
              </h3>
              <div className="space-y-1.5">
                {state.collaborators.map((m) => (
                  <div
                    key={m.collaborator_id}
                    className="px-3 py-2 rounded-xl bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border,rgba(148,163,184,0.14))] flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <p className="text-xs font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                        {m.display_name}
                      </p>
                      <p className="text-[11px] font-mono text-[var(--tl-text-secondary,#94a3b8)]">
                        {m.role}
                      </p>
                    </div>
                    {m.role !== 'owner' && (
                      <button
                        type="button"
                        onClick={() => void handleRemoveMember(m.collaborator_id)}
                        aria-label={t.library.removeSelected}
                        className="w-8 h-8 rounded-lg flex items-center justify-center text-rose-400 hover:bg-rose-500/10"
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>

            {/* Activity Log */}
            {state.activity.length > 0 && (
              <section className="space-y-1.5">
                <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)] inline-flex items-center gap-1.5">
                  <History size={13} />
                  {ct.activityTitle}
                </h3>
                <div className="max-h-32 overflow-y-auto space-y-1 text-xs text-[var(--tl-text-secondary,#94a3b8)]">
                  {state.activity.slice(0, 10).map((a) => (
                    <p key={a.id} className="truncate">
                      <strong className="text-[var(--tl-text-primary,#f1f5f9)]">{a.actor_name}</strong> · {a.action}
                      {a.detail ? ` (${a.detail})` : ''}
                    </p>
                  ))}
                </div>
              </section>
            )}
          </>
        )}

        {errorMsg && (
          <p className="text-xs text-rose-400 flex items-center gap-1">
            <Link2 size={12} />
            {errorMsg}
          </p>
        )}
      </div>
    </MusicBottomSheet>
  );
};
