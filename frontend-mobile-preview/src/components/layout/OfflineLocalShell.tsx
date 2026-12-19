import { useEffect, useState } from 'react';
import { FolderHeart, Home, Menu, Music } from 'lucide-react';
import { translations } from '../../i18n/translations';
import { getLocalRoute, type LocalRoute } from '../../services/offlineBootPolicy';
import { canReadOfflineMusic } from '../../services/musicApi';
import { useAppStore } from '../../store/useAppStore';
import { AppDialog } from '../common/AppDialog';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { OfflinePhotoView } from '../views/OfflinePhotoView';
import { OfflineMusicView } from '../music/OfflineMusicView';
import { MusicPlayerBar } from '../music/player/MusicPlayerBar';

export function OfflineLocalShell({ state, authorized, retry }: {
  state: 'checking-local' | 'offline' | 'denied';
  authorized: boolean;
  retry: () => void;
}) {
  const settings = useAppStore(s => s.settings);
  const copy = translations[settings.language];
  const t = copy.localLibrary;
  const [hash, setHash] = useState(() => window.location.hash);
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    const sync = () => { setHash(window.location.hash); setMenuOpen(false); };
    window.addEventListener('hashchange', sync);
    window.addEventListener('popstate', sync);
    return () => { window.removeEventListener('hashchange', sync); window.removeEventListener('popstate', sync); };
  }, []);

  const route = getLocalRoute(hash);
  const params = new URLSearchParams(hash.split('?')[1]);
  const canRead = state === 'offline' && authorized;
  const canReadMusic = state === 'offline' && authorized && canReadOfflineMusic();
  const menuLabel = copy.header.openMenu;
  const items = [
    { route: 'home', icon: Home, title: copy.sidebar.home },
    { route: 'gallery', icon: FolderHeart, title: copy.sidebar.albumLibrary },
    { route: 'music-lab', icon: Music, title: copy.sidebar.music },
  ] as const;
  const links = (itemsToShow: readonly LocalRoute[] = ['home', 'gallery', 'music-lab']) => (
    <nav aria-label={menuLabel} className="flex flex-col gap-1">
      {items.filter(item => itemsToShow.includes(item.route)).map(item => <a key={item.route} href={`#/${item.route}`}
        onClick={() => setMenuOpen(false)} aria-current={route === item.route ? 'page' : undefined}
        className="min-h-11 inline-flex items-center gap-2 rounded-xl border border-transparent hover:bg-surface-hover aria-[current=page]:border-brand-500/30 aria-[current=page]:bg-brand-600/20 px-3 text-sm leading-tight">
        <item.icon size={17} aria-hidden="true" />{item.title}
      </a>)}
    </nav>
  );
  const routeAllowed = route === 'music-lab' ? canReadMusic : canRead;
  const status = state === 'checking-local' ? t.checking : state === 'denied' || (!authorized && !routeAllowed) ? t.denied : t.offline;

  return <div data-music-motion={settings.disableAllAnimations ? 'off' : undefined} className="flex h-[100dvh] w-full bg-background text-slate-100 overflow-hidden">
    <aside className="hidden md:flex flex-col w-56 shrink-0 glass-panel border-r border-border p-4">
      <strong className="mb-4">IMAGEX</strong>
      {links()}
    </aside>
    <div className="min-w-0 flex flex-1 flex-col">
      <header className="md:hidden shrink-0 glass-panel border-b border-border min-h-[calc(54px+var(--safe-top-compact,env(safe-area-inset-top,0px)))] pt-[calc(6px+var(--safe-top-compact,env(safe-area-inset-top,0px)))] pb-2 pl-[max(14px,env(safe-area-inset-left,0px))] pr-[max(14px,env(safe-area-inset-right,0px))]">
        <div className="flex min-h-[40px] items-center gap-2.5">
          <button type="button" aria-label={menuLabel} aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}
            className="h-10 w-10 inline-flex items-center justify-center rounded-full border border-border bg-surface-elevated leading-tight">
            <Menu size={20} aria-hidden="true" />
          </button>
          <span className="font-extrabold text-[15px]">IMAGEX</span>
        </div>
      </header>
      <main className="flex-1 overflow-y-auto touch-scroll pb-[calc(1rem+var(--music-dock-height,0px))]">
        <div className="p-4 sm:px-6 mx-auto max-w-5xl">
          <p role="status" className="text-sm text-slate-300">{status}</p>
          {state !== 'checking-local' && <button type="button" onClick={retry} className="min-h-10 inline-flex items-center justify-center rounded-xl text-brand-300 px-2 leading-tight">{t.retry}</button>}
          {route === 'home' && <><h1 className="text-xl font-bold my-3">{t.title}</h1><div className="md:hidden">{links(['gallery', 'music-lab'])}</div></>}
        </div>
        <ErrorBoundary>
          {canRead && route === 'gallery' && <OfflinePhotoView key={hash} initialId={params.get('id')} />}
          {canReadMusic && route === 'music-lab' && <OfflineMusicView key={hash} initialRelease={params.get('id')} />}
          {canRead && !canReadMusic && route === 'music-lab' && <p className="px-4 sm:px-6 mx-auto max-w-5xl" role="status">{t.denied}</p>}
        </ErrorBoundary>
      </main>
    </div>
    {menuOpen && <AppDialog onClose={() => setMenuOpen(false)} titleId="offline-menu-title"
      className="m-0 h-[100dvh] max-h-none w-72 max-w-[85vw] bg-surface text-slate-100 border-r border-border shadow-2xl backdrop:bg-black/75">
      <div className="pt-[env(safe-area-inset-top,0px)] pl-[env(safe-area-inset-left,0px)]">
        <div className="flex items-center justify-between px-4 my-2">
          <h2 id="offline-menu-title" className="font-bold">{menuLabel}</h2>
          <button type="button" className="h-11 px-2 rounded-xl hover:bg-surface-hover leading-tight" onClick={() => setMenuOpen(false)}>{t.close}</button>
        </div>
        <div className="px-3">{links()}</div>
      </div>
    </AppDialog>}
    {canReadMusic && <MusicPlayerBar localOnly />}
  </div>;
}
