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

export function readOfflinePhoto(id: string, index: number): Promise<PhotoBytes | undefined> {
  return read('originals', store => store.get(id)).then((items) => (items as PhotoBytes[] | undefined)?.[index]);
}

export function removeOfflinePhotoAlbum(id: string): Promise<void> {
  return write((albums, originals) => { albums.delete(id); originals.delete(id); });
}

export function photoObjectUrl(photo: PhotoBytes): string {
  return URL.createObjectURL(new Blob([photo.bytes], { type: photo.type }));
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
  })().finally(() => inFlight.delete(id));
  inFlight.set(id, save);
  return save;
}
