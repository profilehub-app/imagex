import React, { useMemo, useState, useRef, useEffect } from 'react';
import {
  FolderOpen,
  ChevronDown,
  Search,
  X,
  FolderPlus,
  MoreVertical,
  Edit2,
  Trash2,
} from 'lucide-react';
import { ModalPortal } from '../common/ModalPortal';
import { ContentSafetyBadge, ContentSafetyMenuItem } from '../common/ContentSafetyMenuItem';

export interface GalleryFolderItem {
  id: string;
  name: string;
  count: number;
  contentSafety?: any;
}

interface GalleryFolderMegaMenuProps {
  albumFolders: GalleryFolderItem[];
  totalAlbumsCount: number;
  favoritesCount: number;
  activeAlbumFolder: string | null;
  favoritesOnly: boolean;
  frosted: boolean;
  isEn: boolean;
  t: Record<string, any>;
  onSelectAll: () => void;
  onSelectFavorites: () => void;
  onSelectFolder: (folderName: string) => void;
  onCreateFolder: () => void;
  onRenameFolder: (folderName: string) => void;
  onDeleteFolder: (folderName: string) => Promise<void>;
}

export const GalleryFolderMegaMenu: React.FC<GalleryFolderMegaMenuProps> = ({
  albumFolders,
  totalAlbumsCount,
  favoritesCount,
  activeAlbumFolder,
  favoritesOnly,
  frosted,
  isEn,
  t,
  onSelectAll,
  onSelectFavorites,
  onSelectFolder,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
}) => {
  const [megaOpen, setMegaOpen] = useState(false);
  const [folderQuery, setFolderQuery] = useState('');
  const [mobileCatTab, setMobileCatTab] = useState<'all' | 'pinned' | 'az1' | 'az2' | 'az3'>('all');
  const [activeFolderMenuName, setActiveFolderMenuName] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);

  // Close desktop mega-menu on outside click or Escape
  useEffect(() => {
    if (!megaOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMegaOpen(false);
        setActiveFolderMenuName(null);
      }
    };
    const handleOutside = (e: MouseEvent) => {
      if (window.innerWidth >= 768 && sectionRef.current && !sectionRef.current.contains(e.target as Node)) {
        setMegaOpen(false);
        setActiveFolderMenuName(null);
      }
    };
    document.addEventListener('keydown', handleKey);
    document.addEventListener('mousedown', handleOutside);
    return () => {
      document.removeEventListener('keydown', handleKey);
      document.removeEventListener('mousedown', handleOutside);
    };
  }, [megaOpen]);

  // Top 5 pinned folders on Desktop (prioritizing Geral + highest count)
  const pinnedFolders = useMemo(() => {
    const sorted = [...albumFolders].sort((a, b) => {
      if (a.name === 'Geral') return -1;
      if (b.name === 'Geral') return 1;
      return b.count - a.count || a.name.localeCompare(b.name);
    });
    return sorted.slice(0, 5);
  }, [albumFolders]);

  const pinnedNames = useMemo(() => new Set(pinnedFolders.map(f => f.name)), [pinnedFolders]);

  const filteredFolders = useMemo(() => {
    const q = folderQuery.trim().toLowerCase();
    const list = q
      ? albumFolders.filter(f => f.name.toLowerCase().includes(q))
      : albumFolders;
    return [...list].sort((a, b) => a.name.localeCompare(b.name));
  }, [albumFolders, folderQuery]);

  // Split non-pinned folders across 3 balanced A-Z columns for Desktop 4-column Mega-Menu
  const megaColumns = useMemo(() => {
    const q = folderQuery.trim().toLowerCase();
    const col1Core = pinnedFolders.filter(f => !q || f.name.toLowerCase().includes(q));
    const others = filteredFolders.filter(f => !pinnedNames.has(f.name));
    const chunkSize = Math.max(1, Math.ceil(others.length / 3));
    return {
      pinned: col1Core,
      col2: others.slice(0, chunkSize),
      col3: others.slice(chunkSize, chunkSize * 2),
      col4: others.slice(chunkSize * 2),
    };
  }, [pinnedFolders, filteredFolders, pinnedNames, folderQuery]);

  const totalFolderCount = albumFolders.length;
  const isAllActive = !activeAlbumFolder && !favoritesOnly;
  const isNonPinnedActive = Boolean(activeAlbumFolder && !pinnedNames.has(activeAlbumFolder));

  const inactiveChipCls = frosted
    ? 'bg-stitch-surface-container/55 backdrop-blur-md border border-stitch-outline-variant/50 text-stitch-on-surface-variant hover:border-stitch-primary/60 hover:text-stitch-on-surface'
    : 'bg-stitch-surface-container border border-stitch-outline-variant text-stitch-on-surface-variant hover:border-stitch-primary/60 hover:text-stitch-on-surface';

  const inactiveCountCls = frosted
    ? 'bg-stitch-surface-high/70'
    : 'bg-stitch-surface-high';

  const renderFolderRow = (folder: GalleryFolderItem, compactMobile = false) => {
    const isActive = activeAlbumFolder === folder.name && !favoritesOnly;
    const isCustom = folder.name !== 'Geral';
    return (
      <div key={folder.id} className="relative flex items-center group">
        <button
          type="button"
          onClick={() => {
            onSelectFolder(folder.name);
            setMegaOpen(false);
            setActiveFolderMenuName(null);
          }}
          className={`w-full flex items-center justify-between gap-2 px-3 rounded-[16px] font-label ${
            compactMobile ? 'min-h-[44px] py-2.5 text-stitch-label-sm' : 'py-2 text-stitch-label-md'
          } transition-colors cursor-pointer ${
            isActive
              ? 'bg-stitch-primary text-stitch-on-primary'
              : 'text-stitch-on-surface-variant hover:bg-stitch-surface-container hover:text-stitch-on-surface'
          }`}
        >
          <span className="truncate flex items-center gap-1.5 min-w-0">
            <span className="truncate">{folder.name}</span>
            <ContentSafetyBadge entityType="albumFolders" entityId={folder.name} safetyMeta={folder.contentSafety} />
          </span>
          <span className={`font-stitch-mono text-stitch-mono-xs tabular-nums shrink-0 ${isActive ? 'opacity-80' : ''}`}>
            {folder.count}
          </span>
        </button>

        {isCustom && !compactMobile && (
          <div className="relative shrink-0">
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setActiveFolderMenuName(prev => (prev === folder.name ? null : folder.name));
              }}
              className={`ml-0.5 p-1 rounded-[8px] transition-opacity cursor-pointer ${
                activeFolderMenuName === folder.name
                  ? 'opacity-100 bg-stitch-primary text-white'
                  : 'opacity-0 group-hover:opacity-100 text-stitch-on-surface-variant hover:text-stitch-on-surface hover:bg-stitch-surface-high'
              }`}
              title={t.folderActions || (isEn ? 'Folder actions' : 'Ações da pasta')}
            >
              <MoreVertical size={13} />
            </button>

            {activeFolderMenuName === folder.name && (
              <div
                className="absolute right-0 top-full mt-1 w-44 rounded-[16px] bg-stitch-surface-lowest border border-stitch-outline-variant shadow-2xl p-1.5 z-50"
                onClick={e => e.stopPropagation()}
              >
                <button
                  type="button"
                  onClick={() => {
                    onRenameFolder(folder.name);
                    setActiveFolderMenuName(null);
                    setMegaOpen(false);
                  }}
                  className="w-full text-left px-3 py-2 text-xs font-medium text-stitch-on-surface hover:bg-stitch-surface-container rounded-[10px] flex items-center gap-2 cursor-pointer"
                >
                  <Edit2 size={13} className="text-stitch-primary" />
                  <span>{t.renameFolder || (isEn ? 'Rename Folder' : 'Renomear Pasta')}</span>
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    setActiveFolderMenuName(null);
                    await onDeleteFolder(folder.name);
                  }}
                  className="w-full text-left px-3 py-2 text-xs font-medium text-stitch-on-error-container hover:bg-stitch-error-container/60 rounded-[10px] flex items-center gap-2 cursor-pointer"
                >
                  <Trash2 size={13} className="text-stitch-error" />
                  <span>{t.deleteFolder || (isEn ? 'Delete Folder' : 'Excluir Pasta')}</span>
                </button>
                <div className="my-1 border-t border-stitch-outline-variant/60" />
                <ContentSafetyMenuItem
                  entityType="albumFolders"
                  entityId={folder.name}
                  safetyMeta={folder.contentSafety}
                  variant="menu"
                  onCompleted={() => setActiveFolderMenuName(null)}
                />
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <section
        ref={sectionRef}
        aria-label={isEn ? 'Folder organization' : 'Organização de pastas'}
        className={`relative z-30 rounded-[20px] p-2 flex items-center justify-between gap-2 ${
          frosted
            ? 'bg-stitch-surface-low/45 backdrop-blur-xl border border-stitch-outline-variant/50 shadow-lg'
            : 'bg-stitch-surface-low border border-stitch-outline-variant'
        }`}
      >
        {/* Pinned Folders Strip */}
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar min-w-0">
          {/* All Folders */}
          <button
            type="button"
            onClick={onSelectAll}
            className={`inline-flex items-center gap-1.5 md:gap-2 px-2.5 py-1.5 md:px-3.5 md:py-2 rounded-[16px] font-label text-stitch-label-sm md:text-stitch-label-md transition-colors shrink-0 cursor-pointer ${
              isAllActive
                ? 'bg-stitch-primary text-stitch-on-primary shadow-sm'
                : inactiveChipCls
            }`}
          >
            <span>{t.allFolders || (isEn ? 'All Folders' : 'Todas as Pastas')}</span>
            <span
              data-stitch-badge="true"
              className={`px-1.5 py-0.5 rounded-[12px] font-stitch-mono text-stitch-mono-xs tabular-nums ${
                isAllActive ? 'bg-stitch-surface-lowest/30' : inactiveCountCls
              }`}
            >
              {totalAlbumsCount}
            </span>
          </button>

          {/* Favorites */}
          <button
            type="button"
            onClick={onSelectFavorites}
            className={`inline-flex items-center gap-1.5 md:gap-2 px-2.5 py-1.5 md:px-3.5 md:py-2 rounded-[16px] font-label text-stitch-label-sm md:text-stitch-label-md transition-colors shrink-0 cursor-pointer ${
              favoritesOnly
                ? 'bg-stitch-primary text-stitch-on-primary shadow-sm'
                : inactiveChipCls
            }`}
          >
            <span>{isEn ? 'Favorites' : 'Favoritos'}</span>
            <span
              data-stitch-badge="true"
              className={`px-1.5 py-0.5 rounded-[12px] font-stitch-mono text-stitch-mono-xs tabular-nums ${
                favoritesOnly ? 'bg-stitch-surface-lowest/30' : inactiveCountCls
              }`}
            >
              {favoritesCount}
            </span>
          </button>

          {/* Desktop Divider + Top Pinned Folders */}
          {pinnedFolders.length > 0 && (
            <span
              className={`hidden md:inline-block h-5 w-px mx-0.5 shrink-0 ${
                frosted ? 'bg-stitch-outline-variant/60' : 'bg-stitch-outline-variant/80'
              }`}
              aria-hidden="true"
            />
          )}

          {pinnedFolders.map(folder => {
            const isActive = activeAlbumFolder === folder.name && !favoritesOnly;
            return (
              <button
                key={folder.id}
                type="button"
                onClick={() => onSelectFolder(folder.name)}
                className={`hidden md:inline-flex items-center gap-2 px-3.5 py-2 rounded-[16px] font-label text-stitch-label-md transition-colors shrink-0 cursor-pointer ${
                  isActive
                    ? 'bg-stitch-primary text-stitch-on-primary shadow-sm'
                    : inactiveChipCls
                }`}
              >
                <span className="truncate max-w-[140px]">{folder.name}</span>
                <span
                  data-stitch-badge="true"
                  className={`px-1.5 py-0.5 rounded-[12px] font-stitch-mono text-stitch-mono-xs tabular-nums ${
                    isActive ? 'bg-stitch-surface-lowest/30' : inactiveCountCls
                  }`}
                >
                  {folder.count}
                </span>
              </button>
            );
          })}
        </div>

        {/* Right Mega-Menu Trigger */}
        <div className="flex items-center gap-2 shrink-0">
          {isNonPinnedActive && (
            <span className="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[16px] bg-stitch-primary/20 border border-stitch-primary/40 text-stitch-on-primary-container font-label text-stitch-label-sm">
              <span>{activeAlbumFolder}</span>
            </span>
          )}

          {/* Desktop Browse Folders Button */}
          <button
            type="button"
            data-testid="browse-folders-btn-desktop"
            aria-expanded={megaOpen}
            onClick={() => setMegaOpen(prev => !prev)}
            className={`hidden md:inline-flex items-center gap-2 px-3.5 py-2 rounded-[16px] font-label text-stitch-label-md transition-colors shrink-0 cursor-pointer ${
              frosted
                ? 'bg-stitch-surface-high/60 backdrop-blur-md border border-stitch-outline-variant/60 text-stitch-on-surface hover:border-stitch-primary'
                : 'bg-stitch-surface-high border border-stitch-outline-variant text-stitch-on-surface hover:border-stitch-primary'
            }`}
          >
            <FolderOpen size={16} className="text-stitch-primary" />
            <span>
              {isEn
                ? `Browse ${totalFolderCount} Folders`
                : `Explorar ${totalFolderCount} Pastas`}
            </span>
            <ChevronDown
              size={16}
              className={`text-stitch-on-surface-variant transition-transform ${megaOpen ? 'rotate-180' : ''}`}
            />
          </button>

          {/* Mobile Folders Sheet Trigger */}
          <button
            type="button"
            data-testid="browse-folders-btn-mobile"
            aria-expanded={megaOpen}
            onClick={() => setMegaOpen(prev => !prev)}
            className={`inline-flex md:hidden items-center gap-1.5 px-3 py-1.5 rounded-[16px] font-label text-stitch-label-sm shrink-0 cursor-pointer ${
              frosted
                ? 'bg-stitch-surface-high/60 backdrop-blur-md border border-stitch-primary/40 text-stitch-on-surface'
                : 'bg-stitch-surface-high border border-stitch-primary/40 text-stitch-on-surface'
            }`}
          >
            <FolderOpen size={15} className="text-stitch-primary" />
            <span>{isEn ? `${totalFolderCount} Folders` : `${totalFolderCount} Pastas`}</span>
            <ChevronDown size={15} className="text-stitch-on-surface-variant" />
          </button>
        </div>

        {/* Desktop Mega-Menu Popover */}
        {megaOpen && (
          <div
            data-testid="folder-mega-menu-desktop"
            className={`hidden md:flex absolute left-0 right-0 top-full mt-2 rounded-[20px] shadow-2xl p-4 flex-col gap-3.5 z-50 ${
              frosted
                ? 'bg-stitch-surface-lowest/85 backdrop-blur-2xl border border-stitch-outline-variant/60'
                : 'bg-stitch-surface-lowest border border-stitch-outline-variant'
            }`}
          >
            <div className="flex items-center justify-between gap-3 pb-3 border-b border-stitch-outline-variant/80 flex-wrap">
              <div className="flex items-center gap-2">
                <span className="font-title text-stitch-title-sm text-stitch-on-surface">
                  {t.allFolders || (isEn ? 'All Folders' : 'Todas as Pastas')}
                </span>
                <span className="px-2 py-0.5 rounded-full bg-stitch-surface-high text-stitch-on-surface-variant font-stitch-mono text-stitch-mono-xs tabular-nums">
                  {totalFolderCount}
                </span>
                <span className="font-body text-stitch-body-sm text-stitch-on-surface-variant">
                  {isEn ? '• Grouped & sorted A–Z' : '• Agrupadas e ordenadas A–Z'}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <div className="w-64 flex items-center rounded-[16px] bg-stitch-surface-low border border-stitch-outline-variant px-3 py-1.5 gap-2">
                  <Search size={15} className="text-stitch-on-surface-variant shrink-0" />
                  <input
                    type="search"
                    value={folderQuery}
                    onChange={e => setFolderQuery(e.target.value)}
                    placeholder={isEn ? 'Find a folder...' : 'Buscar uma pasta...'}
                    className="w-full bg-transparent border-none p-0 font-body text-stitch-body-sm text-stitch-on-surface placeholder:text-stitch-on-surface-variant focus:outline-none"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setMegaOpen(false);
                    onCreateFolder();
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[12px] bg-stitch-primary/20 border border-stitch-primary/40 text-stitch-on-primary-container hover:bg-stitch-primary hover:text-white font-label text-stitch-label-sm transition-colors cursor-pointer shrink-0"
                >
                  <FolderPlus size={14} />
                  <span>{t.createFolder || (isEn ? 'New Folder' : 'Nova Pasta')}</span>
                </button>
                <button
                  type="button"
                  aria-label={isEn ? 'Close folder menu' : 'Fechar menu de pastas'}
                  onClick={() => setMegaOpen(false)}
                  className="w-8 h-8 rounded-[12px] bg-stitch-surface-container border border-stitch-outline-variant text-stitch-on-surface-variant hover:text-stitch-on-surface flex items-center justify-center shrink-0 cursor-pointer"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            {/* 4-Column Category Grid */}
            <div className="grid grid-cols-4 gap-4 max-h-[min(75vh,560px)] overflow-y-auto custom-scrollbar pr-1">
              {/* Column 1: Pinned & Core */}
              <div className="flex flex-col gap-1.5">
                <div className="px-2 py-1 flex items-center justify-between">
                  <span className="font-label text-stitch-label-sm text-stitch-on-primary-container">
                    {isEn ? 'Pinned & Core' : 'Fixadas & Principais'}
                  </span>
                  <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant tabular-nums">
                    {megaColumns.pinned.length + 2}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onSelectAll();
                    setMegaOpen(false);
                  }}
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-[16px] font-label text-stitch-label-md transition-colors cursor-pointer ${
                    isAllActive
                      ? 'bg-stitch-primary text-stitch-on-primary'
                      : 'text-stitch-on-surface-variant hover:bg-stitch-surface-container hover:text-stitch-on-surface'
                  }`}
                >
                  <span>{t.allFolders || (isEn ? 'All Folders' : 'Todas as Pastas')}</span>
                  <span className="font-stitch-mono text-stitch-mono-xs tabular-nums opacity-80">{totalAlbumsCount}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onSelectFavorites();
                    setMegaOpen(false);
                  }}
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-[16px] font-label text-stitch-label-md transition-colors cursor-pointer ${
                    favoritesOnly
                      ? 'bg-stitch-primary text-stitch-on-primary'
                      : 'text-stitch-on-surface-variant hover:bg-stitch-surface-container hover:text-stitch-on-surface'
                  }`}
                >
                  <span>{isEn ? 'Favorites' : 'Favoritos'}</span>
                  <span className="font-stitch-mono text-stitch-mono-xs tabular-nums opacity-80">{favoritesCount}</span>
                </button>
                {megaColumns.pinned.map(f => renderFolderRow(f))}
              </div>

              {/* Column 2 */}
              <div className="flex flex-col gap-1.5 pl-4 border-l border-stitch-outline-variant/60">
                <div className="px-2 py-1 flex items-center justify-between">
                  <span className="font-label text-stitch-label-sm text-stitch-on-primary-container">
                    {isEn ? 'Library A–Z (1)' : 'Biblioteca A–Z (1)'}
                  </span>
                  <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant tabular-nums">
                    {megaColumns.col2.length}
                  </span>
                </div>
                {megaColumns.col2.map(f => renderFolderRow(f))}
              </div>

              {/* Column 3 */}
              <div className="flex flex-col gap-1.5 pl-4 border-l border-stitch-outline-variant/60">
                <div className="px-2 py-1 flex items-center justify-between">
                  <span className="font-label text-stitch-label-sm text-stitch-on-primary-container">
                    {isEn ? 'Library A–Z (2)' : 'Biblioteca A–Z (2)'}
                  </span>
                  <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant tabular-nums">
                    {megaColumns.col3.length}
                  </span>
                </div>
                {megaColumns.col3.map(f => renderFolderRow(f))}
              </div>

              {/* Column 4 */}
              <div className="flex flex-col gap-1.5 pl-4 border-l border-stitch-outline-variant/60">
                <div className="px-2 py-1 flex items-center justify-between">
                  <span className="font-label text-stitch-label-sm text-stitch-on-primary-container">
                    {isEn ? 'Library A–Z (3)' : 'Biblioteca A–Z (3)'}
                  </span>
                  <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant tabular-nums">
                    {megaColumns.col4.length}
                  </span>
                </div>
                {megaColumns.col4.map(f => renderFolderRow(f))}
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Mobile Active Non-Pinned Folder Indicator */}
      {activeAlbumFolder && !favoritesOnly && (
        <div
          className={`md:hidden px-3 py-1.5 rounded-[16px] bg-stitch-primary/15 border border-stitch-primary/40 flex items-center justify-between gap-2 ${
            frosted ? 'backdrop-blur-md' : ''
          }`}
        >
          <span className="font-label text-stitch-label-sm text-stitch-on-primary-container truncate">
            {isEn ? 'Folder:' : 'Pasta:'} <strong>{activeAlbumFolder}</strong>
          </span>
          <button
            type="button"
            onClick={onSelectAll}
            className="font-label text-stitch-label-sm text-stitch-primary shrink-0 cursor-pointer"
          >
            {isEn ? 'Reset' : 'Limpar'}
          </button>
        </div>
      )}

      {/* Mobile Bottom Sheet Mega-Menu */}
      {megaOpen && (
        <ModalPortal>
          <div
            data-testid="folder-mega-sheet-mobile"
            className="md:hidden fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-end justify-center"
            role="dialog"
            aria-modal="true"
            onClick={() => setMegaOpen(false)}
          >
            <div
              className="w-full max-w-[430px] max-h-[82vh] rounded-t-2xl bg-stitch-surface-lowest border-t border-x border-stitch-outline-variant shadow-2xl flex flex-col overflow-hidden"
              onClick={e => e.stopPropagation()}
            >
              {/* Sheet Handle & Header */}
              <div className="px-4 pt-2.5 pb-3 border-b border-stitch-outline-variant/80 flex flex-col gap-2.5 shrink-0">
                <div className="w-10 h-1 rounded-full bg-stitch-outline-variant mx-auto" />
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h2 className="font-title text-stitch-title-md text-stitch-on-surface">
                      {t.allFolders || (isEn ? 'All Folders' : 'Todas as Pastas')}
                    </h2>
                    <span className="px-2 py-0.5 rounded-full bg-stitch-surface-high text-stitch-on-surface-variant font-stitch-mono text-stitch-mono-xs tabular-nums">
                      {totalFolderCount}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setMegaOpen(false);
                        onCreateFolder();
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full bg-stitch-primary/20 border border-stitch-primary/40 text-stitch-on-primary-container font-label text-stitch-label-sm"
                    >
                      <FolderPlus size={14} />
                      <span>{isEn ? 'New' : 'Nova'}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={isEn ? 'Close folders' : 'Fechar pastas'}
                      onClick={() => setMegaOpen(false)}
                      className="w-11 h-11 rounded-full bg-stitch-surface-container border border-stitch-outline-variant text-stitch-on-surface-variant flex items-center justify-center"
                    >
                      <X size={18} />
                    </button>
                  </div>
                </div>

                {/* Search Input */}
                <div className="flex items-center rounded-[16px] bg-stitch-surface-low border border-stitch-outline-variant px-3 py-2 gap-2">
                  <Search size={15} className="text-stitch-on-surface-variant shrink-0" />
                  <input
                    type="search"
                    value={folderQuery}
                    onChange={e => setFolderQuery(e.target.value)}
                    placeholder={isEn ? `Find a folder (${totalFolderCount} total)...` : `Buscar pasta (${totalFolderCount} no total)...`}
                    className="w-full bg-transparent border-none p-0 font-body text-stitch-body-sm text-stitch-on-surface placeholder:text-stitch-on-surface-variant focus:outline-none"
                  />
                </div>

                {/* Category Jump Tabs */}
                <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                  {[
                    { id: 'all', label: isEn ? `All (${totalFolderCount})` : `Todas (${totalFolderCount})` },
                    { id: 'pinned', label: isEn ? `Pinned (${megaColumns.pinned.length + 2})` : `Fixadas (${megaColumns.pinned.length + 2})` },
                    { id: 'az1', label: `A–Z (1)` },
                    { id: 'az2', label: `A–Z (2)` },
                    { id: 'az3', label: `A–Z (3)` },
                  ].map(tab => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setMobileCatTab(tab.id as any)}
                      className={`px-2.5 py-1 rounded-full font-label text-stitch-label-sm shrink-0 ${
                        mobileCatTab === tab.id
                          ? 'bg-stitch-primary text-stitch-on-primary'
                          : 'bg-stitch-surface-container text-stitch-on-surface-variant'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Scrollable Category Sections */}
              <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-4">
                {(mobileCatTab === 'all' || mobileCatTab === 'pinned') && (
                  <div className="flex flex-col gap-1.5">
                    <div className="px-1 flex items-center justify-between">
                      <span className="font-label text-stitch-label-sm text-stitch-on-primary-container">
                        {isEn ? 'Pinned & Core' : 'Fixadas & Principais'}
                      </span>
                      <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant tabular-nums">
                        {megaColumns.pinned.length + 2}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          onSelectAll();
                          setMegaOpen(false);
                        }}
                        className={`flex items-center justify-between min-h-[44px] px-3 py-2.5 rounded-[16px] font-label text-stitch-label-sm ${
                          isAllActive
                            ? 'bg-stitch-primary text-stitch-on-primary'
                            : 'bg-stitch-surface-container text-stitch-on-surface-variant'
                        }`}
                      >
                        <span className="truncate">{t.allFolders || (isEn ? 'All Folders' : 'Todas')}</span>
                        <span className="font-stitch-mono text-stitch-mono-xs tabular-nums opacity-80">{totalAlbumsCount}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onSelectFavorites();
                          setMegaOpen(false);
                        }}
                        className={`flex items-center justify-between min-h-[44px] px-3 py-2.5 rounded-[16px] font-label text-stitch-label-sm ${
                          favoritesOnly
                            ? 'bg-stitch-primary text-stitch-on-primary'
                            : 'bg-stitch-surface-container text-stitch-on-surface-variant'
                        }`}
                      >
                        <span className="truncate">{isEn ? 'Favorites' : 'Favoritos'}</span>
                        <span className="font-stitch-mono text-stitch-mono-xs tabular-nums opacity-80">{favoritesCount}</span>
                      </button>
                      {megaColumns.pinned.map(f => renderFolderRow(f, true))}
                    </div>
                  </div>
                )}

                {[
                  { id: 'az1', title: isEn ? 'Folders A–Z (1)' : 'Pastas A–Z (1)', list: megaColumns.col2 },
                  { id: 'az2', title: isEn ? 'Folders A–Z (2)' : 'Pastas A–Z (2)', list: megaColumns.col3 },
                  { id: 'az3', title: isEn ? 'Folders A–Z (3)' : 'Pastas A–Z (3)', list: megaColumns.col4 },
                ].map(grp =>
                  (mobileCatTab === 'all' || mobileCatTab === grp.id) && grp.list.length > 0 ? (
                    <div key={grp.id} className="flex flex-col gap-1.5">
                      <div className="px-1 flex items-center justify-between">
                        <span className="font-label text-stitch-label-sm text-stitch-on-primary-container">{grp.title}</span>
                        <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant tabular-nums">
                          {grp.list.length}
                        </span>
                      </div>
                      <div className="grid grid-cols-2 gap-1.5">
                        {grp.list.map(f => renderFolderRow(f, true))}
                      </div>
                    </div>
                  ) : null
                )}
              </div>
            </div>
          </div>
        </ModalPortal>
      )}
    </>
  );
};
