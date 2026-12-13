import type { AlbumDetail, AlbumRow, Entry, Issue, Manifest, PlaylistDetail, Result, VerificationUpdate } from '../types/musicCatalog';
import { displayCacheScope, recentCollection, getCollectionManifest, verifyCollection, MAX_VERIFICATION_BATCH, MusicCatalogApiError, rememberBinding } from './musicCatalogApi';

type Detail = AlbumDetail | PlaylistDetail;
type Row = Entry | AlbumRow;
export type CollectionSnapshot<D extends Detail> = {
  detail: D;
  partial: boolean;
  issues: Issue[];
  checking: boolean;
  verificationFailed: boolean;
};
type Options = { provider: string; id: string; locale: 'pt-BR' | 'en-US'; market: string; refresh?: boolean; display?: boolean };
type Listener<D extends Detail> = (snapshot: CollectionSnapshot<D>) => void;
const pageOf = (detail: Detail) => 'entries' in detail ? detail.entries : detail.tracks;
const abortError = () => new DOMException('Aborted', 'AbortError');

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const abort = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function transientRetry<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  try { return await operation(); } catch (error) {
    const http = error instanceof MusicCatalogApiError ? error : null;
    if (signal.aborted || !(error instanceof TypeError || http?.isRateLimited ||
      (http && http.status >= 500 && http.detail !== 'catalog_manifest_invalid'))) throw error;
    await wait((http?.retryAfterSec ?? (0.5 + Math.random())) * 1000, signal);
    return operation();
  }
}

/** Each session owns one ordered page producer and bounded, independent verification workers. */
export class MusicCollectionReader<D extends Detail> {
  private readonly controller = new AbortController();
  private readonly subscribers = new Set<Listener<D>>();
  private readonly positions = new Map<string, number>();
  private readonly pending = new Set<string>();
  private readonly priority = new Set<string>();
  private visible: string[] = [];
  private preferVisible = true;
  private selected?: string;
  private readonly failed = new Set<string>();
  private readonly cursors = new Set<string>();
  private owners = 1;
  private closed = false;
  private pageTask?: Promise<CollectionSnapshot<D>>;
  private readonly workers = new Set<Promise<void>>();
  private readonly inFlight = new Set<string>();
  private verificationError?: unknown;
  private snapshot!: CollectionSnapshot<D>;
  private readonly scope: string | null;
  private cachedSnapshot?: CollectionSnapshot<D>;
  private get cacheKey() {
    const { provider, id, locale, market } = this.options;
    return JSON.stringify([this.kind, provider, id, locale, market]);
  }

  private constructor(private readonly kind: 'album' | 'playlist', private readonly options: Options) {
    this.scope = options.display ? displayCacheScope() : null;
  }

  static async open<K extends 'playlist' | 'album'>(kind: K, opts: Options, signal: AbortSignal) {
    type Value = K extends 'album' ? AlbumDetail : PlaylistDetail;
    return new MusicCollectionReader<Value>(kind, opts).initialize(signal);
  }

  private async initialize(signal: AbortSignal) {
    const close = () => this.close();
    if (signal.aborted) throw abortError();
    signal.addEventListener('abort', close, { once: true });
    try {
      const cached = this.scope && !this.options.refresh &&
        recentCollection<CollectionSnapshot<D>>(this.scope, this.cacheKey);
      if (cached) {
        this.snapshot = cached;
        this.cachedSnapshot = cached;
        if (cached.checking) {
          pageOf(cached.detail).items.forEach((row, index) => {
            this.positions.set(row.entry_id!, index);
            if (row.resolution?.status === 'pending') this.pending.add(row.entry_id!);
          });
          this.pump();
        }
        return this;
      }
      const first = await this.fetchPage(null);
      this.integrate(first);
      return this;
    } catch (err) {
      signal.removeEventListener('abort', close);
      this.close();
      throw err;
    }
  }

  private fetchPage(cursor: string | null) {
    const signal = this.controller.signal;
    return transientRetry(() => getCollectionManifest(this.kind, this.options.provider, this.options.id, {
      ...this.options, limit: 50, cursor, refresh: !cursor && this.options.refresh, signal,
    }) as Promise<Result<D>>, signal);
  }

  private assertActive() {
    if (this.controller.signal.aborted) throw abortError();
  }

  private integrate(result: Result<D>) {
    this.assertActive();
    const previous = this.snapshot?.detail;
    const old = previous?.manifest;
    const m = result.data.manifest!;
    const incoming = pageOf(result.data);
    if (m.first_position !== (old?.through_position ?? 0) + 1 ||
        (old && (old.session_id !== m.session_id || old.revision !== m.revision ||
          (old.total_exact !== null && old.total_exact !== m.total_exact))) ||
        incoming.items.some(row => this.positions.has(row.entry_id!)) ||
        (incoming.next_cursor && this.cursors.has(incoming.next_cursor))) throw new Error('collection_manifest_changed');
    const items: Row[] = previous ? [...pageOf(previous).items] : [];
    for (const row of incoming.items) {
      this.positions.set(row.entry_id!, items.length);
      items.push({ ...row, song: this.bind(row) });
      if (row.resolution?.status === 'pending') this.pending.add(row.entry_id!);
      if (row.resolution?.status === 'retryable_error') this.failed.add(row.entry_id!);
    }
    if (incoming.next_cursor) this.cursors.add(incoming.next_cursor);
    const manifest: Manifest = { ...m, first_position: 1,
      filtered_positions: [...(old?.filtered_positions ?? []), ...m.filtered_positions] };
    const issues = [...(this.snapshot?.issues ?? []), ...result.issues];
    this.snapshot = { detail: { ...result.data, manifest, [this.kind === 'playlist' ? 'entries' : 'tracks']:
      { ...incoming, items } }, partial: Boolean(this.snapshot?.partial || result.partial),
      issues, checking: this.pending.size > 0, verificationFailed: this.failed.size > 0 };
    this.emit();
    this.pump();
  }

  private emit() {
    for (const listener of this.subscribers) listener(this.snapshot);
  }

  private bind(update: Row) {
    const song = { ...update.song, artOwner: update.art_owner };
    if (update.resolution?.audio) {
      const { binding_id, ...audio } = update.resolution.audio;
      song.catalogOccurrence = {
        entry_id: update.entry_id!, source_id: update.catalog_source_id ?? null, audio,
        kind: this.kind, collection_id: this.options.id, locale: this.options.locale,
        market: this.options.market, position: update.position!,
      };
      rememberBinding(song.catalogOccurrence, binding_id);
    }
    return song;
  }

  private apply(updates: VerificationUpdate[]) {
    this.assertActive();
    const detail = this.snapshot.detail;
    const page = pageOf(detail);
    const items: Row[] = [...page.items];
    for (const update of updates) {
      const index = this.positions.get(update.entry_id);
      if (index === undefined || items[index].position !== update.position ||
          (items[index].resolution?.seq ?? 0) >= update.resolution.seq || update.resolution.status === 'pending') {
        throw new Error('collection_update_invalid');
      }
      const song = this.bind({ ...items[index], ...update });
      items[index] = { ...items[index], ...update, song };
    }
    for (const update of updates) {
      this.pending.delete(update.entry_id);
      this.priority.delete(update.entry_id);
      if (update.resolution.status === 'retryable_error') this.failed.add(update.entry_id);
    }
    this.snapshot = { ...this.snapshot, checking: this.pending.size > 0, verificationFailed: this.failed.size > 0,
      detail: { ...detail, [this.kind === 'playlist' ? 'entries' : 'tracks']: { ...page, items } } };
    this.emit();
  }

  private pump() {
    const signal = this.controller.signal;
    if (signal.aborted || this.verificationError || this.workers.size >= 2) return;
    const urgent = this.selected && this.pending.has(this.selected) && !this.inFlight.has(this.selected)
      ? this.selected : [...this.priority].find(id => this.pending.has(id) && !this.inFlight.has(id));
    // Reserve the second request for a user selection or the next playback slot.
    if (this.workers.size && !urgent) return;
    const ids: string[] = [];
    if (urgent) ids.push(urgent);
    else {
      // The first playlist row may be ready long before its neighbour (multiple
      // editions). Publish that target immediately, then batch the remaining work.
      const firstPending = this.pending.values().next().value;
      const opening = firstPending !== undefined && this.positions.get(firstPending) === 0;
      const limit = this.kind === 'album' ? MAX_VERIFICATION_BATCH : Math.min(MAX_VERIFICATION_BATCH, opening ? 1 : 2);
      // Keep a lane for sequential progress even during continuous scrolling.
      if (!opening && this.preferVisible) {
        for (const id of this.visible) {
          if (this.pending.has(id) && !this.inFlight.has(id)) ids.push(id);
          if (ids.length >= limit) break;
        }
      }
      this.preferVisible = ids.length === 0;
      for (const id of this.pending) {
        if (ids.length >= limit) break;
        if (!this.inFlight.has(id) && !ids.includes(id)) ids.push(id);
      }
    }
    if (!ids.length) return;
    ids.forEach(id => this.inFlight.add(id));
    const manifest = this.snapshot.detail.manifest!;
    const worker = transientRetry(() => verifyCollection(this.kind, this.options.provider,
      this.options.id, manifest, ids, { ...this.options, signal }), signal)
      .then(updates => this.apply(updates))
      .catch(err => {
        if (signal.aborted) return;
        this.verificationError = err;
        this.snapshot = { ...this.snapshot, checking: false, verificationFailed: true };
        this.emit();
      }).finally(() => {
        ids.forEach(id => this.inFlight.delete(id));
        this.workers.delete(worker);
        this.pump();
      });
    this.workers.add(worker);
  }

  setVisible(ids: string[]) {
    this.visible = [...new Set(ids)];
  }

  // A pointer may become a scroll. Start at most one spare check, without
  // queuing speculative work or changing the selected playback occurrence.
  prepare(id: string) {
    if (this.workers.size >= 2 || this.priority.size || this.selected && this.pending.has(this.selected) ||
        !this.pending.has(id) || this.inFlight.has(id)) return;
    this.priority.add(id);
    this.pump();
    this.priority.delete(id);
  }

  prioritize(id: string, selected = false) {
    if (selected) this.selected = id;
    if (!this.pending.has(id) || this.inFlight.has(id)) return;
    if (!selected) this.priority.add(id);
    this.pump();
  }

  current() { return this.snapshot; }

  // Only the screen may replace an expired reader. Playback, save and download
  // consumers stay attached to the original revision and cannot append a new one.
  async watchForDisplay(signal: AbortSignal, publish: (reader: MusicCollectionReader<D>) => void) {
    let active: MusicCollectionReader<D> = this;
    for (let attempt = 0; ; attempt++) {
      const current = active;
      const render = () => { if (!signal.aborted) publish(current); };
      const detach = current.subscribe(render);
      const unsubscribe = () => {
        detach();
        // Navigation can precede the last audio check by many seconds. Only
        // checkpoint a complete track list. Never carry a cursor across screens.
        if (signal.aborted && current.snapshot.checking) current.cacheDisplay();
      };
      signal.addEventListener('abort', unsubscribe, { once: true });
      render();
      try {
        await current.awaitSettled();
        if (!signal.aborted) current.cacheDisplay();
        return;
      } catch (error) {
        if (signal.aborted || attempt || !(error instanceof MusicCatalogApiError && error.isCursorExpired)) throw error;
        const previous = pageOf(current.current().detail).items;
        const replacement = await new MusicCollectionReader<D>(this.kind, { ...this.options, refresh: true }).initialize(signal);
        try {
          const fresh = pageOf((await replacement.readAll()).detail).items;
          if (previous.some((row, index) => {
            const other = fresh[index];
            return !other || !row.source_occurrence_id || row.source_occurrence_id !== other.source_occurrence_id ||
              row.position !== other.position || row.catalog_source_id !== other.catalog_source_id ||
              row.entry_id !== other.entry_id;
          })) throw error;
          if (signal.aborted) throw abortError();
          active = replacement;
        } catch (failure) {
          replacement.close();
          throw failure;
        }
        unsubscribe();
        signal.removeEventListener('abort', unsubscribe);
        current.close();
      }
    }
  }

  private cacheDisplay() {
    const snapshot = this.snapshot;
    const page = pageOf(snapshot.detail);
    if (!this.scope || snapshot === this.cachedSnapshot || snapshot.partial || snapshot.issues.length ||
        snapshot.verificationFailed || !snapshot.detail.manifest?.origin_exhausted ||
        page.next_cursor || page.items.length > 500) return;
    recentCollection(this.scope, this.cacheKey, snapshot, this.cachedSnapshot);
  }

  subscribe(listener: Listener<D>) {
    this.subscribers.add(listener);
    return () => { this.subscribers.delete(listener); };
  }

  retain() {
    this.assertActive();
    this.owners++;
    let released = false;
    return () => { if (!released) { released = true; this.release(); } };
  }

  private release() {
    if (--this.owners === 0) {
      this.controller.abort();
      this.subscribers.clear();
    }
  }

  close() {
    if (!this.closed) { this.closed = true; this.release(); }
  }

  readAll(): Promise<CollectionSnapshot<D>> {
    if (this.pageTask) return this.pageTask;
    this.pageTask = (async () => {
      this.assertActive();
      while (pageOf(this.snapshot.detail).next_cursor) {
        const cursor = pageOf(this.snapshot.detail).next_cursor!;
        this.integrate(await this.fetchPage(cursor));
      }
      if (this.snapshot.partial || !this.snapshot.detail.manifest?.origin_exhausted ||
          this.snapshot.issues.some(issue => issue.retryable)) throw new Error('collection_manifest_incomplete');
      return this.snapshot;
    })().finally(() => { this.pageTask = undefined; });
    return this.pageTask;
  }

  async awaitSettled() {
    await this.readAll();
    while (this.workers.size) await Promise.all(this.workers);
    this.assertActive();
    if (this.verificationError) throw this.verificationError;
    if (this.failed.size || this.pending.size) throw new Error('collection_verification_incomplete');
    return this.snapshot;
  }

  retry() {
    const release = this.retain();
    this.verificationError = undefined;
    for (const id of this.failed) this.pending.add(id);
    this.failed.clear();
    this.pump();
    return this.awaitSettled().finally(release);
  }
}
