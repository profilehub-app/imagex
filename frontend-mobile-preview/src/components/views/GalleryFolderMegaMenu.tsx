import React, { useMemo, useState, useRef, useEffect } from 'react';
import {
  FolderOpen,
  ChevronDown,
  ChevronRight,
  Search,
  X,
  FolderPlus,
  MoreVertical,
  Edit2,
  Trash2,
  FolderKanban,
  Plus,
  Check,
  Pin,
  PinOff,
} from 'lucide-react';
import { ModalPortal } from '../common/ModalPortal';
import { ContentSafetyBadge, ContentSafetyMenuItem } from '../common/ContentSafetyMenuItem';
import {
  FolderCategory,
  FolderCategoryState,
  formatFolderDisplayName,
  loadFolderCategoryState,
  saveFolderCategoryState,
} from '../../services/galleryFolderCategories';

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
  const [mobileCatTab, setMobileCatTab] = useState<string>('all');
  const [activeFolderMenu, setActiveFolderMenu] = useState<{
    folder: GalleryFolderItem;
    top: number;
    left: number;
  } | null>(null);
  const activeFolderMenuName = activeFolderMenu?.folder.name || null;
  const setActiveFolderMenuName = (val: string | null) => {
    if (!val) setActiveFolderMenu(null);
  };
  const folderMenuRef = useRef<HTMLDivElement | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);

  // User-managed folder categories + collapsible drawer state
  const [catState, setCatState] = useState<FolderCategoryState>(() => loadFolderCategoryState(isEn));
  const [isCreatingCategory, setIsCreatingCategory] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [editingCategoryId, setEditingCategoryId] = useState<string | null>(null);
  const [editingCategoryName, setEditingCategoryName] = useState('');
  const [deletingCategoryId, setDeletingCategoryId] = useState<string | null>(null);

  // Re-sync from localStorage whenever mega-menu opens or albumFolders list changes (e.g. after rename/delete)
  useEffect(() => {
    setCatState(loadFolderCategoryState(isEn));
  }, [megaOpen, albumFolders.length, isEn]);

  const updateCatState = (updater: (prev: FolderCategoryState) => FolderCategoryState) => {
    setCatState(prev => {
      const next = updater(prev);
      saveFolderCategoryState(next);
      return next;
    });
  };

  const handleCreateCategory = () => {
    const clean = newCategoryName.trim();
    if (!clean) return;
    const id = `cat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    updateCatState(prev => ({
      ...prev,
      categories: [...prev.categories, { id, name: clean, createdAt: Date.now() }],
      expandedIds: { ...prev.expandedIds, [id]: true },
    }));
    setNewCategoryName('');
    setIsCreatingCategory(false);
  };

  const handleSaveCategoryRename = (catId: string) => {
    const clean = editingCategoryName.trim();
    if (!clean) {
      setEditingCategoryId(null);
      return;
    }
    updateCatState(prev => ({
      ...prev,
      categories: prev.categories.map(c => (c.id === catId ? { ...c, name: clean } : c)),
    }));
    setEditingCategoryId(null);
  };

  const handleDeleteCategory = (catId: string) => {
    updateCatState(prev => {
      const nextAssignments: Record<string, string> = {};
      for (const [fName, assignedId] of Object.entries(prev.assignments)) {
        if (assignedId !== catId) nextAssignments[fName] = assignedId;
      }
      const nextExpanded = { ...prev.expandedIds };
      delete nextExpanded[catId];
      return {
        ...prev,
        categories: prev.categories.filter(c => c.id !== catId),
        assignments: nextAssignments,
        expandedIds: nextExpanded,
      };
    });
    setDeletingCategoryId(null);
    if (mobileCatTab === catId) setMobileCatTab('all');
  };

  const handleToggleDrawer = (catId: string) => {
    updateCatState(prev => ({
      ...prev,
      expandedIds: {
        ...prev.expandedIds,
        [catId]: !(prev.expandedIds[catId] ?? true),
      },
    }));
  };

  const handleAssignFolderToCategory = (folderName: string, catId: string | null) => {
    updateCatState(prev => {
      const nextAssignments = { ...prev.assignments };
      if (!catId) {
        delete nextAssignments[folderName];
      } else {
        nextAssignments[folderName] = catId;
      }
      return {
        ...prev,
        assignments: nextAssignments,
        expandedIds: catId ? { ...prev.expandedIds, [catId]: true } : prev.expandedIds,
      };
    });
    setActiveFolderMenuName(null);
  };

  const handleTogglePinFolder = (folderName: string) => {
    if (folderName === 'Geral' || folderName === 'General') return;
    updateCatState(prev => {
      const exists = prev.pinnedFolders.includes(folderName);
      const nextPinned = exists
        ? prev.pinnedFolders.filter(n => n !== folderName)
        : [...prev.pinnedFolders, folderName];
      return { ...prev, pinnedFolders: nextPinned };
    });
    setActiveFolderMenuName(null);
  };

  // Close desktop mega-menu on outside click or Escape
  useEffect(() => {
    if (!megaOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (editingCategoryId) {
          setEditingCategoryId(null);
        } else if (isCreatingCategory) {
          setIsCreatingCategory(false);
        } else if (activeFolderMenuName) {
          setActiveFolderMenuName(null);
        } else {
          setMegaOpen(false);
        }
      }
    };
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (folderMenuRef.current && folderMenuRef.current.contains(target)) return;
      if (activeFolderMenu && (!folderMenuRef.current || !folderMenuRef.current.contains(target))) {
        setActiveFolderMenu(null);
      }
      if (window.innerWidth >= 768 && sectionRef.current && !sectionRef.current.contains(target)) {
        setMegaOpen(false);
        setActiveFolderMenu(null);
        setEditingCategoryId(null);
        setDeletingCategoryId(null);
        setIsCreatingCategory(false);
      }
    };
    document.addEventListener('keydown', handleKey);
    document.addEventListener('mousedown', handleOutside);
    return () => {
      document.removeEventListener('keydown', handleKey);
      document.removeEventListener('mousedown', handleOutside);
    };
  }, [megaOpen, editingCategoryId, isCreatingCategory, activeFolderMenuName, activeFolderMenu]);

  // Built-in core folder "Geral" (always present in Pinned & Core, auto-translated)
  const generalFolder = useMemo(() => {
    return (
      albumFolders.find(f => f.name === 'Geral' || f.name === 'General') || {
        id: 'geral-core',
        name: 'Geral',
        count: 0,
      }
    );
  }, [albumFolders]);

  // User-pinned custom folders (explicitly pinned via ⋮ -> Fixar pasta)
  const userPinnedFolders = useMemo(() => {
    const byName = new Map(albumFolders.map(f => [f.name, f]));
    return catState.pinnedFolders
      .map(name => byName.get(name))
      .filter((f): f is GalleryFolderItem => Boolean(f && f.name !== 'Geral' && f.name !== 'General'));
  }, [albumFolders, catState.pinnedFolders]);

  const userPinnedNames = useMemo(() => new Set(userPinnedFolders.map(f => f.name)), [userPinnedFolders]);
  const pinnedNames = useMemo(() => new Set(['Geral', 'General', ...userPinnedNames]), [userPinnedNames]);

  const filteredFolders = useMemo(() => {
    const q = folderQuery.trim().toLowerCase();
    const list = q
      ? albumFolders.filter(f => {
          const display = formatFolderDisplayName(f.name, isEn).toLowerCase();
          return f.name.toLowerCase().includes(q) || display.includes(q);
        })
      : albumFolders;
    return [...list].sort((a, b) => a.name.localeCompare(b.name));
  }, [albumFolders, folderQuery, isEn]);

  // Group folders: Col 1 Pinned & Core (All, Favorites, Geral + user-pinned), Col 2 Fixed "Biblioteca A–Z", Cols 3-4 Custom Categories
  const groupedData = useMemo(() => {
    const q = folderQuery.trim().toLowerCase();
    const pinnedList = userPinnedFolders.filter(f => !q || f.name.toLowerCase().includes(q));
    const generalMatches =
      !q ||
      'geral'.includes(q) ||
      'general'.includes(q);
    const validCatIds = new Set(catState.categories.map(c => c.id));

    const categoryFoldersMap = new Map<string, GalleryFolderItem[]>();
    for (const cat of catState.categories) {
      categoryFoldersMap.set(cat.id, []);
    }

    const libraryAZ: GalleryFolderItem[] = [];
    for (const folder of filteredFolders) {
      if (folder.name === 'Geral' || folder.name === 'General') continue;
      const assignedCatId = catState.assignments[folder.name];
      if (assignedCatId && validCatIds.has(assignedCatId)) {
        categoryFoldersMap.get(assignedCatId)!.push(folder);
      } else if (!userPinnedNames.has(folder.name)) {
        libraryAZ.push(folder);
      }
    }

    return {
      generalMatches,
      pinned: pinnedList,
      libraryAZ,
      categoryFoldersMap,
    };
  }, [userPinnedFolders, filteredFolders, userPinnedNames, folderQuery, catState.categories, catState.assignments]);

  const totalFolderCount = albumFolders.length;
  const isAllActive = !activeAlbumFolder && !favoritesOnly;
  const isNonPinnedActive = Boolean(activeAlbumFolder && !pinnedNames.has(activeAlbumFolder));
  const hasSearchQuery = folderQuery.trim().length > 0;

  const inactiveChipCls = frosted
    ? 'bg-stitch-surface-container/55 backdrop-blur-md border border-stitch-outline-variant/50 text-stitch-on-surface-variant hover:border-stitch-primary/60 hover:text-stitch-on-surface'
    : 'bg-stitch-surface-container border border-stitch-outline-variant text-stitch-on-surface-variant hover:border-stitch-primary/60 hover:text-stitch-on-surface';

  const inactiveCountCls = frosted
    ? 'bg-stitch-surface-high/70'
    : 'bg-stitch-surface-high';

  const openFolderActionsMenu = (e: React.MouseEvent<HTMLButtonElement>, folder: GalleryFolderItem) => {
    e.preventDefault();
    e.stopPropagation();
    if (activeFolderMenu?.folder.name === folder.name) {
      setActiveFolderMenu(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const menuWidth = 220;
    const estimatedHeight = 270;
    const left = Math.max(12, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 12));
    let top = rect.bottom + 4;
    if (top + estimatedHeight > window.innerHeight - 12 && rect.top > estimatedHeight + 12) {
      top = Math.max(12, rect.top - estimatedHeight - 4);
    }
    setActiveFolderMenu({ folder, top, left });
  };

  const renderFolderRow = (folder: GalleryFolderItem, compactMobile = false, showPinBadge = false) => {
    const isActive = activeAlbumFolder === folder.name && !favoritesOnly;
    const isMenuOpen = activeFolderMenuName === folder.name;
    const displayName = formatFolderDisplayName(folder.name, isEn);
    return (
      <div key={folder.id} className="relative flex items-center group">
        <button
          type="button"
          onClick={() => {
            onSelectFolder(folder.name);
            setMegaOpen(false);
            setActiveFolderMenu(null);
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
            {showPinBadge && (
              <Pin size={11} className={`shrink-0 ${isActive ? 'text-stitch-on-primary/80' : 'text-stitch-on-primary-container/80'}`} />
            )}
            <span className="truncate">{displayName}</span>
            <ContentSafetyBadge entityType="albumFolders" entityId={folder.name} safetyMeta={folder.contentSafety} />
          </span>
          <span
            className={`font-stitch-mono text-stitch-mono-xs tabular-nums shrink-0 transition-opacity ${
              isActive ? 'opacity-80' : ''
            } ${!compactMobile ? (isMenuOpen ? 'opacity-0' : 'group-hover:opacity-0 group-focus-within:opacity-0') : ''}`}
          >
            {folder.count}
          </span>
        </button>

        {/* Actions trigger: overlaid on right on desktop so row width & count align 100% with core rows */}
        <button
          type="button"
          onClick={e => openFolderActionsMenu(e, folder)}
          className={`${
            compactMobile
              ? 'ml-0.5 w-9 h-9 shrink-0 opacity-75 text-stitch-on-surface-variant hover:text-stitch-on-surface hover:bg-stitch-surface-high'
              : `absolute right-1.5 w-6 h-6 ${
                  isMenuOpen
                    ? 'opacity-100 bg-stitch-primary text-white'
                    : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 bg-stitch-surface-high/90 text-stitch-on-surface-variant hover:text-stitch-on-surface'
                }`
          } rounded-[8px] transition-opacity cursor-pointer flex items-center justify-center`}
          aria-label={t.folderActions || (isEn ? 'Folder actions' : 'Ações da pasta')}
          title={t.folderActions || (isEn ? 'Folder actions' : 'Ações da pasta')}
        >
          <MoreVertical size={compactMobile ? 15 : 13} />
        </button>
      </div>
    );
  };

  // Collapsible Category Drawer ("Gaveta") Renderer — shared by Desktop & Mobile
  const renderCategoryDrawer = (cat: FolderCategory, compactMobile = false) => {
    const foldersInCat = groupedData.categoryFoldersMap.get(cat.id) || [];
    const isExpanded = hasSearchQuery ? foldersInCat.length > 0 : (catState.expandedIds[cat.id] ?? true);
    const isEditing = editingCategoryId === cat.id;
    const isDeleting = deletingCategoryId === cat.id;

    return (
      <div
        key={cat.id}
        className="rounded-[16px] bg-stitch-surface-low/65 border border-stitch-outline-variant/60 overflow-visible flex flex-col transition-colors hover:border-stitch-outline-variant"
      >
        {/* Drawer Header */}
        <div className="px-2.5 py-2 flex items-center justify-between gap-1.5 group/cat">
          {isEditing ? (
            <form
              onSubmit={e => {
                e.preventDefault();
                handleSaveCategoryRename(cat.id);
              }}
              className="flex items-center gap-1 flex-1 min-w-0"
            >
              <input
                type="text"
                autoFocus
                value={editingCategoryName}
                onChange={e => setEditingCategoryName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Escape') setEditingCategoryId(null);
                }}
                aria-label={isEn ? 'Edit category name' : 'Editar nome da categoria'}
                className="w-full min-w-0 px-2 py-1 rounded-[8px] bg-stitch-surface-lowest border border-stitch-primary font-label text-stitch-label-sm text-stitch-on-surface"
              />
              <button
                type="submit"
                aria-label={isEn ? 'Save category name' : 'Salvar nome da categoria'}
                className="w-6 h-6 rounded-[8px] bg-stitch-primary text-stitch-on-primary flex items-center justify-center shrink-0 cursor-pointer"
              >
                <Check size={12} />
              </button>
              <button
                type="button"
                aria-label={isEn ? 'Cancel' : 'Cancelar'}
                onClick={() => setEditingCategoryId(null)}
                className="w-6 h-6 rounded-[8px] bg-stitch-surface-container text-stitch-on-surface-variant flex items-center justify-center shrink-0 cursor-pointer"
              >
                <X size={12} />
              </button>
            </form>
          ) : isDeleting ? (
            <div className="flex items-center justify-between gap-1.5 flex-1 min-w-0">
              <span className="font-label text-stitch-label-sm text-stitch-on-error-container truncate">
                {isEn ? 'Delete category?' : 'Excluir categoria?'}
              </span>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => handleDeleteCategory(cat.id)}
                  className="px-2 py-0.5 rounded-[8px] bg-stitch-error text-white font-label text-stitch-label-sm cursor-pointer"
                >
                  {isEn ? 'Yes' : 'Sim'}
                </button>
                <button
                  type="button"
                  onClick={() => setDeletingCategoryId(null)}
                  className="px-2 py-0.5 rounded-[8px] bg-stitch-surface-container text-stitch-on-surface-variant font-label text-stitch-label-sm cursor-pointer"
                >
                  {isEn ? 'No' : 'Não'}
                </button>
              </div>
            </div>
          ) : (
            <>
              <button
                type="button"
                aria-expanded={isExpanded}
                onClick={() => handleToggleDrawer(cat.id)}
                className={`flex items-center gap-1.5 flex-1 min-w-0 text-left cursor-pointer ${
                  compactMobile ? 'min-h-[36px]' : ''
                }`}
              >
                <ChevronRight
                  size={14}
                  className={`text-stitch-on-primary-container shrink-0 transition-transform duration-200 ${
                    isExpanded ? 'rotate-90' : ''
                  }`}
                />
                <span className="font-label text-stitch-label-sm text-stitch-on-primary-container truncate">
                  {cat.name}
                </span>
                <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant tabular-nums shrink-0 ml-auto pr-1">
                  {foldersInCat.length}
                </span>
              </button>

              {/* Inline Edit / Delete Category Actions */}
              <div
                className={`flex items-center gap-0.5 shrink-0 transition-opacity ${
                  compactMobile ? 'opacity-100' : 'opacity-0 group-hover/cat:opacity-100 focus-within:opacity-100'
                }`}
              >
                <button
                  type="button"
                  aria-label={isEn ? `Rename category ${cat.name}` : `Renomear categoria ${cat.name}`}
                  title={isEn ? 'Rename category' : 'Renomear categoria'}
                  onClick={e => {
                    e.stopPropagation();
                    setDeletingCategoryId(null);
                    setEditingCategoryId(cat.id);
                    setEditingCategoryName(cat.name);
                  }}
                  className="w-6 h-6 rounded-[8px] text-stitch-on-surface-variant hover:text-stitch-on-primary-container hover:bg-stitch-surface-high flex items-center justify-center cursor-pointer"
                >
                  <Edit2 size={12} />
                </button>
                <button
                  type="button"
                  aria-label={isEn ? `Delete category ${cat.name}` : `Excluir categoria ${cat.name}`}
                  title={isEn ? 'Delete category' : 'Excluir categoria'}
                  onClick={e => {
                    e.stopPropagation();
                    setEditingCategoryId(null);
                    setDeletingCategoryId(cat.id);
                  }}
                  className="w-6 h-6 rounded-[8px] text-stitch-on-surface-variant hover:text-stitch-error hover:bg-stitch-error-container/50 flex items-center justify-center cursor-pointer"
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </>
          )}
        </div>

        {/* Collapsible Drawer Body ("Gaveta") */}
        {isExpanded && (
          <div className="px-1.5 pb-2 pt-1 border-t border-stitch-outline-variant/40">
            {foldersInCat.length > 0 ? (
              <div
                className={`flex flex-col gap-1 overflow-y-auto whisper-scroll ${
                  compactMobile ? 'max-h-[220px]' : 'max-h-[195px]'
                }`}
              >
                {foldersInCat.map(f => renderFolderRow(f, compactMobile))}
              </div>
            ) : (
              <p className="px-2 py-2 font-body text-[11px] leading-snug text-stitch-on-surface-variant/75">
                {isEn
                  ? 'Empty drawer — use ⋮ on any folder to move it here.'
                  : 'Gaveta vazia — use ⋮ em uma pasta para mover para cá.'}
              </p>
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
                isAllActive ? 'bg-black/20' : inactiveCountCls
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
                favoritesOnly ? 'bg-black/20' : inactiveCountCls
              }`}
            >
              {favoritesCount}
            </span>
          </button>

          {/* Desktop Divider + Core Geral + User-Pinned Folders */}
          <span
            className={`hidden md:inline-block h-5 w-px mx-0.5 shrink-0 ${
              frosted ? 'bg-stitch-outline-variant/60' : 'bg-stitch-outline-variant/80'
            }`}
            aria-hidden="true"
          />

          {[generalFolder, ...userPinnedFolders].map(folder => {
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
                <span className="truncate max-w-[140px]">{formatFolderDisplayName(folder.name, isEn)}</span>
                <span
                  data-stitch-badge="true"
                  className={`px-1.5 py-0.5 rounded-[12px] font-stitch-mono text-stitch-mono-xs tabular-nums ${
                    isActive ? 'bg-black/20' : inactiveCountCls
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
              <span>{formatFolderDisplayName(activeAlbumFolder, isEn)}</span>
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
            <FolderOpen size={16} className="text-stitch-on-primary-container" />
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
            <FolderOpen size={15} className="text-stitch-on-primary-container" />
            <span>{isEn ? `${totalFolderCount} Folders` : `${totalFolderCount} Pastas`}</span>
            <ChevronDown size={15} className="text-stitch-on-surface-variant" />
          </button>
        </div>

        {/* Desktop Mega-Menu Popover (Fixed-height box with ultra-discreet scrolling & collapsible drawers) */}
        {megaOpen && (
          <div
            data-testid="folder-mega-menu-desktop"
            className={`hidden md:flex absolute left-0 right-0 top-full mt-2 rounded-[20px] shadow-2xl p-4 flex-col gap-3 z-50 ${
              frosted
                ? 'bg-stitch-surface-lowest/90 backdrop-blur-2xl border border-stitch-outline-variant/60'
                : 'bg-stitch-surface-lowest border border-stitch-outline-variant'
            }`}
          >
            {/* Header Row */}
            <div className="flex items-center justify-between gap-3 pb-3 border-b border-stitch-outline-variant/80 flex-wrap">
              <div className="flex items-center gap-2">
                <span className="font-title text-stitch-title-sm text-stitch-on-surface">
                  {t.allFolders || (isEn ? 'All Folders' : 'Todas as Pastas')}
                </span>
                <span className="px-2 py-0.5 rounded-full bg-stitch-surface-high text-stitch-on-surface-variant font-stitch-mono text-stitch-mono-xs tabular-nums">
                  {totalFolderCount}
                </span>
                <span className="font-body text-stitch-body-sm text-stitch-on-surface-variant">
                  {isEn ? '• Grouped by category, sorted A–Z' : '• Agrupadas por categoria, ordenadas A–Z'}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <div
                  data-stitch-well="true"
                  className="w-56 xl:w-64 flex items-center rounded-[16px] bg-stitch-surface-low border border-stitch-outline-variant px-3 py-1.5 gap-2"
                >
                  <Search size={15} className="text-stitch-on-surface-variant shrink-0" />
                  <input
                    type="search"
                    value={folderQuery}
                    onChange={e => setFolderQuery(e.target.value)}
                    placeholder={isEn ? 'Find a folder...' : 'Buscar uma pasta...'}
                    className="w-full bg-transparent border-none p-0 font-body text-stitch-body-sm text-stitch-on-surface placeholder:text-stitch-on-surface-variant"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setIsCreatingCategory(prev => !prev)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[12px] font-label text-stitch-label-sm transition-colors cursor-pointer shrink-0 border ${
                    isCreatingCategory
                      ? 'bg-stitch-primary text-stitch-on-primary border-stitch-primary'
                      : 'bg-stitch-surface-container border-stitch-outline-variant text-stitch-on-surface hover:border-stitch-primary'
                  }`}
                >
                  <FolderKanban size={14} className={isCreatingCategory ? 'text-white' : 'text-stitch-on-primary-container'} />
                  <span>{isEn ? 'New Category' : 'Nova Categoria'}</span>
                </button>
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

            {/* Inline New Category Creator Strip */}
            {isCreatingCategory && (
              <form
                onSubmit={e => {
                  e.preventDefault();
                  handleCreateCategory();
                }}
                className="flex items-center gap-2 px-3 py-2 rounded-[14px] bg-stitch-surface-low border border-stitch-primary/40"
              >
                <FolderKanban size={15} className="text-stitch-on-primary-container shrink-0" />
                <input
                  type="text"
                  autoFocus
                  value={newCategoryName}
                  onChange={e => setNewCategoryName(e.target.value)}
                  placeholder={isEn ? 'Category name (e.g. Campaigns, Favorites, Work)...' : 'Nome da categoria (ex.: Campanhas, Estúdio, Projetos)...'}
                  className="flex-1 min-w-0 bg-transparent border-none p-0 font-body text-stitch-body-sm text-stitch-on-surface placeholder:text-stitch-on-surface-variant"
                />
                <button
                  type="submit"
                  disabled={!newCategoryName.trim()}
                  className="inline-flex items-center gap-1 px-3 py-1 rounded-[10px] bg-stitch-primary text-stitch-on-primary disabled:opacity-45 font-label text-stitch-label-sm cursor-pointer shrink-0"
                >
                  <Plus size={13} />
                  <span>{isEn ? 'Create' : 'Criar'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsCreatingCategory(false);
                    setNewCategoryName('');
                  }}
                  className="px-2 py-1 rounded-[10px] bg-stitch-surface-container text-stitch-on-surface-variant hover:text-stitch-on-surface font-label text-stitch-label-sm cursor-pointer shrink-0"
                >
                  {isEn ? 'Cancel' : 'Cancelar'}
                </button>
              </form>
            )}

            {/* Fixed-Height 4-Column Layout: Col 1 Pinned, Col 2 Biblioteca A–Z, Cols 3-4 Collapsible Category Drawers */}
            <div className="grid grid-cols-4 gap-4 h-[360px] max-h-[60vh]">
              {/* Column 1: Pinned & Core (3 built-in auto-translated principals + user-pinned folders) */}
              <div className="flex flex-col gap-1.5 h-full overflow-y-auto whisper-scroll pr-1">
                <div className="px-2 py-1 flex items-center justify-between shrink-0">
                  <span className="font-label text-stitch-label-sm text-stitch-on-primary-container">
                    {isEn ? 'Pinned & Core' : 'Fixadas & Principais'}
                  </span>
                  <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant tabular-nums">
                    {groupedData.pinned.length + 3}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onSelectAll();
                    setMegaOpen(false);
                  }}
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-[16px] font-label text-stitch-label-md transition-colors cursor-pointer shrink-0 ${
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
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-[16px] font-label text-stitch-label-md transition-colors cursor-pointer shrink-0 ${
                    favoritesOnly
                      ? 'bg-stitch-primary text-stitch-on-primary'
                      : 'text-stitch-on-surface-variant hover:bg-stitch-surface-container hover:text-stitch-on-surface'
                  }`}
                >
                  <span>{isEn ? 'Favorites' : 'Favoritos'}</span>
                  <span className="font-stitch-mono text-stitch-mono-xs tabular-nums opacity-80">{favoritesCount}</span>
                </button>
                {groupedData.generalMatches && (
                  <button
                    type="button"
                    onClick={() => {
                      onSelectFolder(generalFolder.name);
                      setMegaOpen(false);
                    }}
                    className={`w-full flex items-center justify-between px-3 py-2 rounded-[16px] font-label text-stitch-label-md transition-colors cursor-pointer shrink-0 ${
                      activeAlbumFolder === generalFolder.name && !favoritesOnly
                        ? 'bg-stitch-primary text-stitch-on-primary'
                        : 'text-stitch-on-surface-variant hover:bg-stitch-surface-container hover:text-stitch-on-surface'
                    }`}
                  >
                    <span>{formatFolderDisplayName(generalFolder.name, isEn)}</span>
                    <span className="font-stitch-mono text-stitch-mono-xs tabular-nums opacity-80">{generalFolder.count}</span>
                  </button>
                )}
                {groupedData.pinned.length > 0 && (
                  <div className="my-0.5 border-t border-stitch-outline-variant/40 shrink-0" />
                )}
                {groupedData.pinned.map(f => renderFolderRow(f, false, true))}
              </div>

              {/* Column 2: Fixed "Biblioteca A–Z" (sem número 1) */}
              <div className="flex flex-col gap-1.5 pl-4 border-l border-stitch-outline-variant/60 h-full overflow-y-auto whisper-scroll pr-1">
                <div className="px-2 py-1 flex items-center justify-between shrink-0">
                  <span className="font-label text-stitch-label-sm text-stitch-on-primary-container">
                    {isEn ? 'Library A–Z' : 'Biblioteca A–Z'}
                  </span>
                  <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant tabular-nums">
                    {groupedData.libraryAZ.length}
                  </span>
                </div>
                {groupedData.libraryAZ.length > 0 ? (
                  groupedData.libraryAZ.map(f => renderFolderRow(f))
                ) : (
                  <p className="px-2 py-2 font-body text-stitch-body-sm text-stitch-on-surface-variant/70">
                    {isEn ? 'No uncategorized folders.' : 'Nenhuma pasta sem categoria.'}
                  </p>
                )}
              </div>

              {/* Columns 3 & 4: User Custom Categories (Collapsible Drawers / Gavetas in 2-col scrollable area) */}
              <div className="col-span-2 pl-4 border-l border-stitch-outline-variant/60 h-full overflow-y-auto whisper-scroll pr-1">
                {catState.categories.length > 0 ? (
                  <div className="grid grid-cols-2 gap-3 content-start">
                    {catState.categories.map(cat => renderCategoryDrawer(cat, false))}
                  </div>
                ) : (
                  <div className="h-full flex flex-col items-center justify-center text-center gap-2 px-6">
                    <FolderKanban size={24} className="text-stitch-on-primary-container/70" />
                    <p className="font-label text-stitch-label-md text-stitch-on-surface">
                      {isEn ? 'No custom categories yet' : 'Nenhuma categoria personalizada ainda'}
                    </p>
                    <p className="font-body text-stitch-body-sm text-stitch-on-surface-variant">
                      {isEn
                        ? 'Create collapsible category drawers to group your folders.'
                        : 'Crie categorias em gaveta para organizar suas pastas do seu jeito.'}
                    </p>
                    <button
                      type="button"
                      onClick={() => setIsCreatingCategory(true)}
                      className="mt-1 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[12px] bg-stitch-primary text-stitch-on-primary font-label text-stitch-label-sm cursor-pointer"
                    >
                      <Plus size={14} />
                      <span>{isEn ? 'New Category' : 'Nova Categoria'}</span>
                    </button>
                  </div>
                )}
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
            className="font-label text-stitch-label-sm text-stitch-on-primary-container shrink-0 cursor-pointer"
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
                      onClick={() => setIsCreatingCategory(prev => !prev)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full bg-stitch-surface-container border border-stitch-outline-variant text-stitch-on-surface font-label text-stitch-label-sm"
                    >
                      <FolderKanban size={13} className="text-stitch-on-primary-container" />
                      <span>{isEn ? '+ Cat' : '+ Cat'}</span>
                    </button>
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

                {/* Inline New Category Creator (Mobile) */}
                {isCreatingCategory && (
                  <form
                    onSubmit={e => {
                      e.preventDefault();
                      handleCreateCategory();
                    }}
                    className="flex items-center gap-1.5 px-3 py-2 rounded-[14px] bg-stitch-surface-low border border-stitch-primary/40"
                  >
                    <input
                      type="text"
                      autoFocus
                      value={newCategoryName}
                      onChange={e => setNewCategoryName(e.target.value)}
                      placeholder={isEn ? 'New category name...' : 'Nome da nova categoria...'}
                      className="flex-1 min-w-0 bg-transparent border-none p-0 font-body text-stitch-body-sm text-stitch-on-surface placeholder:text-stitch-on-surface-variant"
                    />
                    <button
                      type="submit"
                      disabled={!newCategoryName.trim()}
                      className="px-3 py-1 rounded-[10px] bg-stitch-primary text-stitch-on-primary disabled:opacity-45 font-label text-stitch-label-sm shrink-0"
                    >
                      {isEn ? 'Create' : 'Criar'}
                    </button>
                  </form>
                )}

                {/* Search Input */}
                <div
                  data-stitch-well="true"
                  className="flex items-center rounded-[16px] bg-stitch-surface-low border border-stitch-outline-variant px-3 py-2 gap-2"
                >
                  <Search size={15} className="text-stitch-on-surface-variant shrink-0" />
                  <input
                    type="search"
                    value={folderQuery}
                    onChange={e => setFolderQuery(e.target.value)}
                    placeholder={isEn ? `Find a folder (${totalFolderCount} total)...` : `Buscar pasta (${totalFolderCount} no total)...`}
                    className="w-full bg-transparent border-none p-0 font-body text-stitch-body-sm text-stitch-on-surface placeholder:text-stitch-on-surface-variant"
                  />
                </div>

                {/* Category Jump Tabs */}
                <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                  {[
                    { id: 'all', label: isEn ? `All (${totalFolderCount})` : `Todas (${totalFolderCount})` },
                    { id: 'pinned', label: isEn ? `Pinned (${groupedData.pinned.length + 3})` : `Fixadas (${groupedData.pinned.length + 3})` },
                    { id: 'az', label: isEn ? `Library A–Z (${groupedData.libraryAZ.length})` : `Biblioteca A–Z (${groupedData.libraryAZ.length})` },
                    ...catState.categories.map(c => ({
                      id: c.id,
                      label: `${c.name} (${(groupedData.categoryFoldersMap.get(c.id) || []).length})`,
                    })),
                  ].map(tab => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setMobileCatTab(tab.id)}
                      className={`px-2.5 py-1.5 rounded-full font-label text-stitch-label-sm shrink-0 ${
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

              {/* Scrollable Category Sections (with ultra-discreet scrollbar) */}
              <div className="flex-1 overflow-y-auto whisper-scroll p-3 flex flex-col gap-3">
                {(mobileCatTab === 'all' || mobileCatTab === 'pinned') && (
                  <div className="flex flex-col gap-1.5">
                    <div className="px-1 flex items-center justify-between">
                      <span className="font-label text-stitch-label-sm text-stitch-on-primary-container">
                        {isEn ? 'Pinned & Core' : 'Fixadas & Principais'}
                      </span>
                      <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant tabular-nums">
                        {groupedData.pinned.length + 3}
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
                      {groupedData.generalMatches && (
                        <button
                          type="button"
                          onClick={() => {
                            onSelectFolder(generalFolder.name);
                            setMegaOpen(false);
                          }}
                          className={`col-span-2 flex items-center justify-between min-h-[44px] px-3 py-2.5 rounded-[16px] font-label text-stitch-label-sm ${
                            activeAlbumFolder === generalFolder.name && !favoritesOnly
                              ? 'bg-stitch-primary text-stitch-on-primary'
                              : 'bg-stitch-surface-container text-stitch-on-surface-variant'
                          }`}
                        >
                          <span className="truncate">{formatFolderDisplayName(generalFolder.name, isEn)}</span>
                          <span className="font-stitch-mono text-stitch-mono-xs tabular-nums opacity-80">{generalFolder.count}</span>
                        </button>
                      )}
                    </div>
                    {groupedData.pinned.length > 0 && (
                      <div className="flex flex-col gap-1 mt-1">
                        {groupedData.pinned.map(f => renderFolderRow(f, true, true))}
                      </div>
                    )}
                  </div>
                )}

                {(mobileCatTab === 'all' || mobileCatTab === 'az') && (
                  <div className="flex flex-col gap-1.5">
                    <div className="px-1 flex items-center justify-between">
                      <span className="font-label text-stitch-label-sm text-stitch-on-primary-container">
                        {isEn ? 'Library A–Z' : 'Biblioteca A–Z'}
                      </span>
                      <span className="font-stitch-mono text-stitch-mono-xs text-stitch-on-surface-variant tabular-nums">
                        {groupedData.libraryAZ.length}
                      </span>
                    </div>
                    {groupedData.libraryAZ.length > 0 ? (
                      <div className="flex flex-col gap-1">
                        {groupedData.libraryAZ.map(f => renderFolderRow(f, true))}
                      </div>
                    ) : (
                      <p className="px-2 py-1 font-body text-stitch-body-sm text-stitch-on-surface-variant/70">
                        {isEn ? 'No uncategorized folders.' : 'Nenhuma pasta sem categoria.'}
                      </p>
                    )}
                  </div>
                )}

                {/* Custom Collapsible Category Drawers on Mobile */}
                {catState.categories
                  .filter(cat => mobileCatTab === 'all' || mobileCatTab === cat.id)
                  .map(cat => renderCategoryDrawer(cat, true))}
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* Portal Folder Actions Menu (never clipped by overflow-y-auto columns or drawers) */}
      {activeFolderMenu && (
        <ModalPortal>
          <div
            ref={folderMenuRef}
            style={{
              position: 'fixed',
              top: `${activeFolderMenu.top}px`,
              left: `${activeFolderMenu.left}px`,
              zIndex: 99999,
            }}
            className="w-[220px] rounded-[16px] bg-stitch-surface-lowest border border-stitch-outline-variant shadow-2xl p-1.5 text-stitch-on-surface"
            onClick={e => e.stopPropagation()}
          >
            {/* Pin / Unpin Folder Action */}
            {activeFolderMenu.folder.name !== 'Geral' && activeFolderMenu.folder.name !== 'General' && (
              <>
                <button
                  type="button"
                  onClick={() => handleTogglePinFolder(activeFolderMenu.folder.name)}
                  className="w-full text-left px-2.5 py-1.5 text-xs font-medium text-stitch-on-surface hover:bg-stitch-surface-container rounded-[10px] flex items-center gap-2 cursor-pointer"
                >
                  {userPinnedNames.has(activeFolderMenu.folder.name) ? (
                    <>
                      <PinOff size={13} className="text-stitch-tertiary" />
                      <span>{isEn ? 'Unpin Folder' : 'Desafixar Pasta'}</span>
                    </>
                  ) : (
                    <>
                      <Pin size={13} className="text-stitch-on-primary-container" />
                      <span>{isEn ? 'Pin Folder' : 'Fixar Pasta'}</span>
                    </>
                  )}
                </button>
                <div className="my-1 border-t border-stitch-outline-variant/60" />
              </>
            )}

            <div className="px-2.5 py-1 text-[10px] font-label uppercase tracking-wider text-stitch-on-surface-variant/80">
              {isEn ? 'Move to Category' : 'Mover para Categoria'}
            </div>
            <div className="max-h-36 overflow-y-auto whisper-scroll flex flex-col gap-0.5">
              <button
                type="button"
                onClick={() => handleAssignFolderToCategory(activeFolderMenu.folder.name, null)}
                className={`w-full text-left px-2.5 py-1.5 text-xs font-medium rounded-[10px] flex items-center justify-between gap-2 cursor-pointer ${
                  !catState.assignments[activeFolderMenu.folder.name]
                    ? 'bg-stitch-primary/15 text-stitch-on-primary-container'
                    : 'text-stitch-on-surface hover:bg-stitch-surface-container'
                }`}
              >
                <span className="truncate">{isEn ? 'Library A–Z' : 'Biblioteca A–Z'}</span>
                {!catState.assignments[activeFolderMenu.folder.name] && <Check size={12} className="text-stitch-on-primary-container shrink-0" />}
              </button>
              {catState.categories.map(cat => {
                const isAssigned = catState.assignments[activeFolderMenu.folder.name] === cat.id;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => handleAssignFolderToCategory(activeFolderMenu.folder.name, cat.id)}
                    className={`w-full text-left px-2.5 py-1.5 text-xs font-medium rounded-[10px] flex items-center justify-between gap-2 cursor-pointer ${
                      isAssigned
                        ? 'bg-stitch-primary/15 text-stitch-on-primary-container'
                        : 'text-stitch-on-surface hover:bg-stitch-surface-container'
                    }`}
                  >
                    <span className="truncate">{cat.name}</span>
                    {isAssigned && <Check size={12} className="text-stitch-on-primary-container shrink-0" />}
                  </button>
                );
              })}
            </div>

            {activeFolderMenu.folder.name !== 'Geral' && (
              <>
                <div className="my-1 border-t border-stitch-outline-variant/60" />
                <button
                  type="button"
                  onClick={() => {
                    const name = activeFolderMenu.folder.name;
                    setActiveFolderMenu(null);
                    setMegaOpen(false);
                    onRenameFolder(name);
                  }}
                  className="w-full text-left px-2.5 py-1.5 text-xs font-medium text-stitch-on-surface hover:bg-stitch-surface-container rounded-[10px] flex items-center gap-2 cursor-pointer"
                >
                  <Edit2 size={13} className="text-stitch-on-primary-container" />
                  <span>{t.renameFolder || (isEn ? 'Rename Folder' : 'Renomear Pasta')}</span>
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const name = activeFolderMenu.folder.name;
                    setActiveFolderMenu(null);
                    await onDeleteFolder(name);
                  }}
                  className="w-full text-left px-2.5 py-1.5 text-xs font-medium text-stitch-on-error-container hover:bg-stitch-error-container/60 rounded-[10px] flex items-center gap-2 cursor-pointer"
                >
                  <Trash2 size={13} className="text-stitch-error" />
                  <span>{t.deleteFolder || (isEn ? 'Delete Folder' : 'Excluir Pasta')}</span>
                </button>
                <div className="my-1 border-t border-stitch-outline-variant/60" />
                <ContentSafetyMenuItem
                  entityType="albumFolders"
                  entityId={activeFolderMenu.folder.name}
                  safetyMeta={activeFolderMenu.folder.contentSafety}
                  variant="menu"
                  onCompleted={() => setActiveFolderMenu(null)}
                />
              </>
            )}
          </div>
        </ModalPortal>
      )}
    </>
  );
};
