/**
 * 2-tab Import Wizard: Public Link (Spotify / YouTube Music) + Local Files / M3U / CSV
 * (Plan 3 §5.6 & Plan 2 §8 I1).
 */

import { Download } from 'lucide-react';
import { MusicActionButton } from './MusicActionButton';
import { MusicToggleSwitch } from './MusicToggleSwitch';
import { Loader2 } from 'lucide-react';
import React, { useRef, useState } from 'react';
import { AlertTriangle, FileAudio, Link2, Upload } from 'lucide-react';
import type { MusicImportPreviewResponse } from '../../../../services/musicApi';
import { isRssFeedUrl } from '../../../../services/musicCatalogApi';
import { MusicCoverMosaic } from './MusicCoverMosaic';

export interface MusicImportWizardProps {
  initialUrl?: string;
  preview: MusicImportPreviewResponse | null;
  loadingPreview: boolean;
  startingJob: boolean;
  errorMsg: string | null;
  labels: {
    tabLink: string;
    tabFiles: string;
    linkPlaceholder: string;
    previewBtn: string;
    providerSpotify: string;
    providerYoutube: string;
    providerRss?: string;
    partialWindowNotice: string;
    destinationLabel: string;
    alsoSaveOffline: string;
    startImportBtn: string;
    dropFilesTitle: string;
    dropFilesHint: string;
    chooseFilesBtn: string;
    loading: string;
  };
  onRequestPreview: (url: string) => void;
  onConfirmImport: (opts: { alsoSaveOffline: boolean }) => void;
  onSelectLocalFiles: (files: FileList | File[]) => void;
}

export const MusicImportWizard: React.FC<MusicImportWizardProps> = ({
  initialUrl = '',
  preview,
  loadingPreview,
  startingJob,
  errorMsg,
  labels,
  onRequestPreview,
  onConfirmImport,
  onSelectLocalFiles,
}) => {
  const [tab, setTab] = useState<'link' | 'files'>('link');
  const [urlInput, setUrlInput] = useState(initialUrl);
  const [alsoSaveOffline, setAlsoSaveOffline] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const detectedBadge = /spotify\.com|spotify\.link|spoti\.fi/i.test(urlInput)
    ? labels.providerSpotify
    : /youtube\.com|youtu\.be/i.test(urlInput)
      ? labels.providerYoutube
      : isRssFeedUrl(urlInput)
        ? (labels.providerRss || 'Podcast RSS')
        : null;

  const estimatedMb = preview ? Math.max(1, Math.round((preview.items.length || 1) * 6.5)) : 0;

  return (
    <div className="space-y-4">
      {/* 2-tab switch */}
      <div className="flex gap-2 border-b border-[var(--tl-border,rgba(148,163,184,0.16))] pb-2">
        <button
          type="button"
          onClick={() => setTab('link')}
          className={`min-h-[40px] px-4 rounded-full text-xs font-bold inline-flex items-center gap-1.5 transition-colors ${
            tab === 'link'
              ? 'bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]'
              : 'bg-[var(--tl-surface-elevated,rgba(30,41,59,0.7))] text-[var(--tl-text-secondary,#cbd5e1)]'
          }`}
        >
          <Link2 size={14} />
          {labels.tabLink}
        </button>
        <button
          type="button"
          onClick={() => setTab('files')}
          className={`min-h-[40px] px-4 rounded-full text-xs font-bold inline-flex items-center gap-1.5 transition-colors ${
            tab === 'files'
              ? 'bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]'
              : 'bg-[var(--tl-surface-elevated,rgba(30,41,59,0.7))] text-[var(--tl-text-secondary,#cbd5e1)]'
          }`}
        >
          <FileAudio size={14} />
          {labels.tabFiles}
        </button>
      </div>

      {tab === 'link' ? (
        <div className="space-y-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (urlInput.trim()) onRequestPreview(urlInput.trim());
            }}
            className="flex flex-col sm:flex-row gap-2"
          >
            <div className="min-w-0 flex-1">
              <input
                type="url"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder={labels.linkPlaceholder}
                className={`w-full h-12 px-4 rounded-xl bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-base text-[var(--tl-text-primary,#f1f5f9)] focus:outline-none focus:border-[var(--tl-accent,#38bdf8)]`}
              />
              {detectedBadge && (
                <span className="mt-1.5 inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold bg-[var(--tl-accent-soft,rgba(56,189,248,0.18))] text-[var(--music-accent-strong)]">
                  {detectedBadge}
                </span>
              )}
            </div>
            <button
              type="submit"
              disabled={!urlInput.trim() || loadingPreview}
              className="h-12 self-start w-full sm:w-auto inline-flex items-center justify-center leading-tight gap-2 px-5 rounded-xl text-sm font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] disabled:opacity-45 shrink-0"
            >
              {loadingPreview && <Loader2 size={16} className="music-action-spinner music-busy-spinner" />}
              {loadingPreview ? labels.loading : labels.previewBtn}
            </button>
          </form>

          {errorMsg && (
            <div role="alert" className="flex items-start gap-2.5 p-3.5 rounded-xl bg-rose-500/[0.12] border border-rose-500/30 text-xs text-rose-200">
              <AlertTriangle size={16} className="shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {preview && (
            <div className="rounded-2xl p-4 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.75))] border border-[var(--tl-border,rgba(148,163,184,0.18))] space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-3 min-w-0">
                  <div className="w-16 h-16 rounded-xl overflow-hidden shrink-0">
                    <MusicCoverMosaic
                      covers={
                        preview.cover_url
                          ? [preview.cover_url]
                          : preview.items
                              .map((it) => it.cover_url)
                              .filter((u): u is string => Boolean(u))
                              .slice(0, 4)
                      }
                      alt={preview.title}
                      sizeClass="w-16 h-16"
                      roundedClass="rounded-xl"
                      iconSize={22}
                    />
                  </div>
                  <div className="min-w-0">
                    <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-[var(--tl-accent-soft,rgba(56,189,248,0.18))] text-[var(--music-accent-strong)] mb-1">
                      {preview.provider === 'spotify' ? labels.providerSpotify : labels.providerYoutube}
                    </span>
                    <h3 className="text-base font-extrabold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                      {preview.title}
                    </h3>
                    {preview.description && (
                      <p className="text-xs text-[var(--tl-text-secondary,#cbd5e1)] line-clamp-2 mt-0.5">
                        {preview.description}
                      </p>
                    )}
                    <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] mt-0.5">
                      {labels.destinationLabel}
                    </p>
                  </div>
                </div>
                <span className="text-xs font-mono font-bold text-[var(--tl-text-secondary,#cbd5e1)] shrink-0">
                  {preview.items.length}
                  {preview.total_hint && preview.total_hint > preview.items.length
                    ? ` / ${preview.total_hint}`
                    : ''}
                </span>
              </div>

              {preview.access === 'partial' && (
                <div className="p-2.5 rounded-xl bg-amber-500/[0.12] border border-amber-400/30 text-xs text-amber-200">
                  {labels.partialWindowNotice
                    .replace('{seen}', String(preview.items.length))
                    .replace('{total}', String(preview.total_hint ?? preview.items.length))}
                </div>
              )}

              {/* Ordered preview rows (first 12 with track cover art) */}
              <div className="max-h-60 overflow-y-auto space-y-1 border-y border-[var(--tl-border,rgba(148,163,184,0.12))] py-2">
                {preview.items.slice(0, 12).map((item) => (
                  <div key={`${item.origin_entry_id}-${item.position}`} className="flex items-center gap-2.5 text-xs py-1">
                    <span className="w-6 text-right font-mono text-[var(--tl-text-secondary,#94a3b8)] shrink-0">
                      {item.position}
                    </span>
                    <div className="w-7 h-7 rounded overflow-hidden shrink-0">
                      <MusicCoverMosaic
                        covers={item.cover_url ? [item.cover_url] : []}
                        alt={item.title}
                        sizeClass="w-7 h-7"
                        roundedClass="rounded"
                        iconSize={12}
                      />
                    </div>
                    <span className="font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                      {item.title}
                    </span>
                    {item.artists && item.artists.length > 0 && (
                      <span className="text-[var(--tl-text-secondary,#94a3b8)] truncate">
                        · {item.artists.join(', ')}
                      </span>
                    )}
                  </div>
                ))}
              </div>

              {/* Independent offline save checkbox (§5.6) */}
              <label className="flex items-center gap-2.5 text-xs text-[var(--tl-text-primary,#f1f5f9)] cursor-pointer">
                <MusicToggleSwitch checked={alsoSaveOffline} onChange={setAlsoSaveOffline} />
                <span>{labels.alsoSaveOffline.replace('{mb}', String(estimatedMb))}</span>
              </label>

              <MusicActionButton
                busy={startingJob}
                disabled={startingJob}
                onClick={() => onConfirmImport({ alsoSaveOffline })}
                icon={<Download size={17} />}
                iconSize={17}
                label={startingJob ? labels.loading : labels.startImportBtn}
                primary
                className="w-full h-11 text-sm font-bold disabled:opacity-45"
              />
            </div>
          )}
        </div>
      ) : (
        /* Tab 2: Local Files & .m3u/.m3u8/.csv Drag & Drop */
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            if (e.dataTransfer.files?.length) {
              onSelectLocalFiles(e.dataTransfer.files);
            }
          }}
          className={`rounded-2xl border-2 border-dashed p-8 text-center space-y-3 transition-colors ${
            dragOver
              ? 'border-[var(--tl-accent,#38bdf8)] bg-[var(--tl-accent-soft,rgba(56,189,248,0.1))]'
              : 'border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.5))]'
          }`}
        >
          <Upload size={28} className="mx-auto text-[var(--music-accent-strong)]" />
          <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)]">
            {labels.dropFilesTitle}
          </p>
          <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] max-w-md mx-auto">
            {labels.dropFilesHint}
          </p>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".mp3,.m4a,.m4b,.flac,.opus,.ogg,.wav,.m3u,.m3u8,.csv"
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) onSelectLocalFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="min-h-[44px] px-5 rounded-full text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]"
          >
            {labels.chooseFilesBtn}
          </button>
        </div>
      )}
    </div>
  );
};
