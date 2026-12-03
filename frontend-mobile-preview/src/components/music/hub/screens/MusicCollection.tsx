/**
 * Collection expansion screen (`screen=collection`, "Show all" from any shelf).
 * Supports both remote `GET /{p}/collections/{id}` and local device shelves.
 */

import React, { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { isSong, type Item, type Song } from '../../../../types/musicCatalog';
import type { MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { translations } from '../../../../i18n/translations';
import { getCatalogCollection, MusicCatalogApiError } from '../../../../services/musicCatalogApi';
import { composeMusicHome } from '../../../../services/musicHome';
import { MusicEntityCard } from '../parts/MusicEntityCard';
import { MusicScreenState } from '../parts/MusicScreenState';

export interface MusicCollectionProps {
  provider?: string;
  scope?: 'remote' | 'device';
  collectionId: string;
  onNavigate: (next: MusicRouteState) => void;
  onBack: () => void;
  onPlaySong: (song: Song) => void;
  onLanAuthRequired?: () => void;
}

function humanizeCollectionId(collectionId: string, locale: 'pt-BR' | 'en-US'): string {
  const known: Record<string, [string, string]> = {
    new_releases: ['Novos lançamentos', 'New releases'],
    charts: ['Paradas e em alta', 'Charts & trending'],
    local_releases: ['Álbuns na sua biblioteca', 'Albums in your library'],
    local_tracks: ['Em alta na sua biblioteca', 'Trending in your library'],
    local_playlists: ['Suas playlists', 'Your playlists'],
    canonical_moods: ['Momentos e gêneros', 'Moods & genres'],
  };
  if (known[collectionId]) {
    return locale === 'pt-BR' ? known[collectionId][0] : known[collectionId][1];
  }
  const stripped = collectionId
    .replace(/^ytm_/, '')
    .replace(/_[a-f0-9]{8}$/i, '')
    .replace(/_/g, ' ')
    .trim();
  if (!stripped) return collectionId;
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

export const MusicCollection: React.FC<MusicCollectionProps> = ({
  provider = 'youtube_music',
  scope = 'remote',
  collectionId,
  onNavigate,
  onBack,
  onPlaySong,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const dt = t.discovery;

  const store = useMusicStore();
  const [items, setItems] = useState<Item[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [title, setTitle] = useState(() => humanizeCollectionId(collectionId, language));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setTitle(humanizeCollectionId(collectionId, language));
    if (scope === 'device' && !collectionId.startsWith('local_')) {
      const home = composeMusicHome({
        locale: language,
        listeningHistory: store.listeningHistory,
        recordings: store.recordings,
        releases: store.releases,
        likedTracks: store.likedTracks,
        playlists: store.playlists,
        offlineIndex: store.offlineIndex,
        savedAlbums: Object.values(store.savedAlbums),
        pinnedItems: store.pinnedItems,
      });
      const match = home.shelves.find((s) => s.id === collectionId);
      setItems(match?.items || []);
      setTitle(match?.title || humanizeCollectionId(collectionId, language));
      setNextCursor(null);
      return;
    }

    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const res = await getCatalogCollection(provider, collectionId, {
          locale: language,
          market: language === 'pt-BR' ? 'BR' : 'US',
          signal: ctrl.signal,
        });
        setItems(res.data.items || []);
        setNextCursor(res.data.next_cursor);
      } catch (err) {
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired?.();
        }
        setError(t.states.errorDesc);
      } finally {
        setLoading(false);
      }
    })();
    return () => ctrl.abort();
  }, [
    scope,
    provider,
    collectionId,
    language,
    store.listeningHistory,
    store.recordings,
    store.releases,
    store.likedTracks,
    store.playlists,
    store.offlineIndex,
    store.savedAlbums,
    store.pinnedItems,
    onLanAuthRequired,
    t.states.errorDesc,
  ]);

  const loadMore = async () => {
    if (!nextCursor || loading) return;
    setLoading(true);
    try {
      const res = await getCatalogCollection(provider, collectionId, {
        locale: language,
        market: language === 'pt-BR' ? 'BR' : 'US',
        cursor: nextCursor,
      });
      setItems((prev) => [...prev, ...(res.data.items || [])]);
      setNextCursor(res.data.next_cursor);
    } catch {
      setNextCursor(null);
    } finally {
      setLoading(false);
    }
  };

  const handleOpen = (item: Item) => {
    const isDev = item.ref.provider === 'device';
    if (isSong(item)) onPlaySong(item);
    else if (item.ref.kind === 'album') {
      onNavigate({ screen: 'album', scope: isDev ? 'device' : 'remote', provider: isDev ? undefined : item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'artist') {
      onNavigate({ screen: 'artist', scope: isDev ? 'device' : 'remote', provider: isDev ? undefined : item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'playlist') {
      onNavigate({ screen: 'playlist', scope: isDev ? 'device' : 'remote', provider: isDev ? undefined : item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'podcast') {
      onNavigate({ screen: 'podcast', provider: item.ref.provider, id: item.ref.id });
    }
  };

  return (
    <div className="space-y-5 pb-4">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onBack}
          aria-label={t.back}
          className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center bg-[var(--tl-surface-elevated,#1e293b)] text-[var(--tl-text-primary,#f1f5f9)]"
        >
          <ArrowLeft size={18} />
        </button>
        <h1 className="text-2xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)] truncate">
          {title}
        </h1>
      </div>

      {loading && items.length === 0 ? (
        <MusicScreenState variant="loading" title={t.loading} />
      ) : error && items.length === 0 ? (
        <MusicScreenState variant="error" title={t.states.errorTitle} description={error} />
      ) : items.length === 0 ? (
        <MusicScreenState variant="empty" title={t.states.emptyTitle} description={t.states.emptyDesc} />
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
            {items.map((item) => (
              <MusicEntityCard
                key={`${item.ref.provider}:${item.ref.kind}:${item.ref.id}`}
                item={item}
                playLabel={dt.menu.playNow}
                onOpen={handleOpen}
                onPlay={(it) => (isSong(it) ? onPlaySong(it) : handleOpen(it))}
              />
            ))}
          </div>

          {nextCursor && (
            <div className="flex justify-center pt-2">
              <button
                type="button"
                onClick={loadMore}
                disabled={loading}
                className="min-h-[44px] px-6 rounded-full text-sm font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
              >
                {loading ? t.loading : dt.loadMore}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
};
