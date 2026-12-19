import type { Album, ImageItem } from '../types';

export const OFFLINE_PHOTOS_CHANGED_EVENT = 'imagex:photo-offline-changed';

interface PhotoManifest {
  id: string;
  title: string;
  revision: string;
  coverIndex: number;
  photos: Array<{ id: string; title: string }>;
}

interface PhotoBytes {
  bytes: ArrayBuffer;
  type: string;
}

export type OfflinePhotoAlbum = PhotoManifest & { cover: PhotoBytes };

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('imagex-offline-photos', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('albums', { keyPath: 'id' });
      request.result.createObjectStore('originals');
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('photo_database_blocked'));
    request.onsuccess = () => resolve(request.result);
  });
}

async function read<T>(store: string, query: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = query(db.transaction(store).objectStore(store));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

async function write(update: (albums: IDBObjectStore, originals: IDBObjectStore) => void): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['albums', 'originals'], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
      try { update(tx.objectStore('albums'), tx.objectStore('originals')); }
      catch (error) { tx.abort(); reject(error); }
    });
  } finally {
    db.close();
  }
}

export function listOfflinePhotoAlbums(): Promise<OfflinePhotoAlbum[]> {
  return read('albums', store => store.getAll());
}

export async function listOfflinePhotoAlbumIds(): Promise<Set<string>> {
  const items = await listOfflinePhotoAlbums();
  return new Set(items.map(item => item.id));
}

export function readOfflinePhoto(id: string, index: number): Promise<PhotoBytes | undefined> {
  return read('originals', store => store.get(id)).then((items) => (items as PhotoBytes[] | undefined)?.[index]);
}

export async function readOfflineAlbumPhotos(id: string): Promise<PhotoBytes[] | undefined> {
  return read('originals', store => store.get(id));
}

export async function removeOfflinePhotoAlbum(id: string): Promise<void> {
  await write((albums, originals) => { albums.delete(id); originals.delete(id); });
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OFFLINE_PHOTOS_CHANGED_EVENT));
  }
}

export function photoObjectUrl(photo: PhotoBytes): string {
  return URL.createObjectURL(new Blob([photo.bytes], { type: photo.type }));
}

export async function listOfflinePhotoAlbumsAsAlbums(): Promise<{
  albums: Album[];
  revokeAll: () => void;
}> {
  const items = await listOfflinePhotoAlbums();
  const createdUrls: string[] = [];
  const albums: Album[] = items.map(item => {
    const coverUrl = photoObjectUrl(item.cover);
    createdUrls.push(coverUrl);
    return {
      id: item.id,
      title: item.title,
      sourceUrl: '',
      sourceDomain: 'offline',
      coverImage: coverUrl,
      rawCoverImage: coverUrl,
      imageCount: item.photos.length,
      resolvedOriginalCount: item.photos.length,
      totalSizeBytes: item.cover.bytes.byteLength,
      createdAt: '',
      updatedAt: '',
      isFavorite: false,
      folder: 'Offline',
      mediaType: 'photo',
      images: [],
      tags: ['offline'],
      extractionMode: 'classic',
      aiModel: 'offline',
      durationSeconds: 0,
      sourceOrigin: 'local',
    };
  });
  return {
    albums,
    revokeAll: () => {
      for (const u of createdUrls) {
        try { URL.revokeObjectURL(u); } catch { /* ignore */ }
      }
    },
  };
}

export async function loadOfflinePhotoAlbumAsAlbum(id: string): Promise<{
  album: Album;
  revokeAll: () => void;
} | null> {
  const items = await listOfflinePhotoAlbums();
  const manifest = items.find(item => item.id === id);
  if (!manifest) return null;
  const originals = (await readOfflineAlbumPhotos(id)) || [];
  if (!originals.length) return null;

  const createdUrls: string[] = [];
  const images: ImageItem[] = manifest.photos.map((photo, index) => {
    const bytes = originals[index] || manifest.cover;
    const url = photoObjectUrl(bytes);
    createdUrls.push(url);
    const rawExt = (bytes.type.split('/')[1] || 'jpeg').toLowerCase();
    const safeFormat: ImageItem['format'] =
      rawExt === 'png' || rawExt === 'webp' || rawExt === 'avif' || rawExt === 'apng' || rawExt === 'gif'
        ? rawExt
        : 'jpeg';
    return {
      id: photo.id,
      title: photo.title || `#${index + 1}`,
      thumbnailUrl: url,
      previewUrl: url,
      originalUrl: url,
      rawThumbnailUrl: url,
      rawOriginalUrl: url,
      width: 0,
      height: 0,
      fileSizeBytes: bytes.bytes.byteLength,
      aspectRatio: '1:1',
      megapixels: 0,
      format: safeFormat,
      isResolvedOriginal: true,
      status: 'resolved',
      aestheticScore: 0,
      sharpnessScore: 0,
      colorPalette: [],
      tags: ['offline'],
      isFavorite: false,
      mediaType: 'image',
    };
  });
  const totalBytes = originals.reduce((sum, p) => sum + (p?.bytes?.byteLength || 0), 0);
  const coverUrl = images[manifest.coverIndex]?.originalUrl || images[0]?.originalUrl || '';

  return {
    album: {
      id: manifest.id,
      title: manifest.title,
      sourceUrl: '',
      sourceDomain: 'offline',
      coverImage: coverUrl,
      rawCoverImage: coverUrl,
      imageCount: images.length,
      resolvedOriginalCount: images.length,
      totalSizeBytes: totalBytes,
      createdAt: '',
      updatedAt: '',
      isFavorite: false,
      folder: 'Offline',
      mediaType: 'photo',
      images,
      tags: ['offline'],
      extractionMode: 'classic',
      aiModel: 'offline',
      durationSeconds: 0,
      sourceOrigin: 'local',
    },
    revokeAll: () => {
      for (const u of createdUrls) {
        try { URL.revokeObjectURL(u); } catch { /* ignore */ }
      }
    },
  };
}

async function fetchOriginal(path: string): Promise<PhotoBytes> {
  const response = await fetch(path, { cache: 'no-store', credentials: 'same-origin', redirect: 'error' });
  const type = response.headers.get('Content-Type')?.split(';')[0] || '';
  if (response.status !== 200 || !/^image\/(jpeg|png|webp|avif|bmp|tiff)$/i.test(type)) {
    throw new Error(`photo_response_${response.status}`);
  }
  const bytes = await response.arrayBuffer();
  const length = response.headers.get('Content-Length');
  if (!bytes.byteLength || (length !== null && Number(length) !== bytes.byteLength)) {
    throw new Error('photo_incomplete');
  }
  const url = photoObjectUrl({ bytes, type });
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('photo_decode_failed');
  } finally {
    URL.revokeObjectURL(url);
  }
  return { bytes, type };
}

const inFlight = new Map<string, Promise<void>>();

export function saveOfflinePhotoAlbum(id: string, onProgress: (saved: number, total: number) => void): Promise<void> {
  const current = inFlight.get(id);
  if (current) return current;
  const save = (async () => {
    const path = `/api/albums/${encodeURIComponent(id)}/offline`;
    const loadManifest = async (): Promise<PhotoManifest> => {
      const response = await fetch(path, { cache: 'no-store', credentials: 'same-origin', redirect: 'error' });
      if (response.status !== 200) throw new Error(`photo_manifest_${response.status}`);
      const manifest: PhotoManifest = await response.json();
      if (manifest.id !== id || typeof manifest.title !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.revision)
        || !Array.isArray(manifest.photos) || !manifest.photos.length
        || !Number.isInteger(manifest.coverIndex) || !manifest.photos[manifest.coverIndex]
        || manifest.photos.some(photo => !/^[a-f0-9]{64}$/.test(photo?.id))
        || new Set(manifest.photos.map(photo => photo.id)).size !== manifest.photos.length) {
        throw new Error('photo_manifest_invalid');
      }
      return manifest;
    };
    const manifest = await loadManifest();
    const images: PhotoBytes[] = [];
    for (const photo of manifest.photos) {
      images.push(await fetchOriginal(`${path}/${photo.id}?revision=${manifest.revision}`));
      onProgress(images.length, manifest.photos.length);
    }
    if ((await loadManifest()).revision !== manifest.revision) throw new Error('photo_manifest_changed');
    await write((albums, originals) => {
      albums.put({ ...manifest, cover: images[manifest.coverIndex] });
      originals.put(images, id);
    });
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(OFFLINE_PHOTOS_CHANGED_EVENT));
    }
  })().finally(() => inFlight.delete(id));
  inFlight.set(id, save);
  return save;
}
