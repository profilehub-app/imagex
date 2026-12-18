export interface FolderCategory {
  id: string;
  name: string;
  createdAt: number;
}

export interface FolderCategoryState {
  categories: FolderCategory[];
  /** Map of folderName -> categoryId */
  assignments: Record<string, string>;
  /** Map of categoryId -> boolean (true = drawer open, false = collapsed) */
  expandedIds: Record<string, boolean>;
}

const STORAGE_KEY = 'imagex_gallery_folder_categories_v1';

const createDefaultState = (isEn: boolean): FolderCategoryState => {
  const cat1Id = 'cat-collections';
  const cat2Id = 'cat-archive';
  return {
    categories: [
      { id: cat1Id, name: isEn ? 'Collections' : 'Coleções', createdAt: 1 },
      { id: cat2Id, name: isEn ? 'Archive' : 'Arquivo', createdAt: 2 },
    ],
    assignments: {},
    expandedIds: {
      [cat1Id]: true,
      [cat2Id]: true,
    },
  };
};

export function loadFolderCategoryState(isEn: boolean): FolderCategoryState {
  if (typeof window === 'undefined') return createDefaultState(isEn);
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createDefaultState(isEn);
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.categories)) {
      return createDefaultState(isEn);
    }
    const categories: FolderCategory[] = parsed.categories
      .filter((c: any) => c && typeof c.id === 'string' && typeof c.name === 'string' && c.name.trim())
      .map((c: any) => ({
        id: c.id,
        name: c.name.trim(),
        createdAt: typeof c.createdAt === 'number' ? c.createdAt : Date.now(),
      }));
    const validIds = new Set(categories.map(c => c.id));
    const assignments: Record<string, string> = {};
    if (parsed.assignments && typeof parsed.assignments === 'object') {
      for (const [folderName, catId] of Object.entries(parsed.assignments)) {
        if (typeof catId === 'string' && validIds.has(catId)) {
          assignments[folderName] = catId;
        }
      }
    }
    const expandedIds: Record<string, boolean> = {};
    if (parsed.expandedIds && typeof parsed.expandedIds === 'object') {
      for (const [catId, val] of Object.entries(parsed.expandedIds)) {
        if (validIds.has(catId)) {
          expandedIds[catId] = Boolean(val);
        }
      }
    }
    return { categories, assignments, expandedIds };
  } catch {
    return createDefaultState(isEn);
  }
}

export function saveFolderCategoryState(state: FolderCategoryState): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

export function syncRenamedFolderInCategories(oldName: string, newName: string): void {
  if (!oldName || !newName || oldName === newName) return;
  const state = loadFolderCategoryState(false);
  if (state.assignments[oldName]) {
    state.assignments[newName] = state.assignments[oldName];
    delete state.assignments[oldName];
    saveFolderCategoryState(state);
  }
}

export function syncDeletedFolderInCategories(folderName: string): void {
  if (!folderName) return;
  const state = loadFolderCategoryState(false);
  if (state.assignments[folderName]) {
    delete state.assignments[folderName];
    saveFolderCategoryState(state);
  }
}
