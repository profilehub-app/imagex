import { translations } from '../../i18n/translations';
import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { Terminal, Copy, Trash2, Download, Search, Check, Code, LayoutList, Server } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';

type LogSource = 'client' | 'server';
type ServerLogFilter = 'all' | 'notifications' | 'player' | 'errors';
type ServerConnectionStatus = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'restricted';

interface ServerLogEntry {
  seq: number;
  ts: string;
  level: string;
  logger: string;
  tag: string;
  message: string;
}

interface ServerLogsResponse {
  items: ServerLogEntry[];
  latestSeq: number;
  oldestSeq: number;
  bufferSize: number;
  bufferCapacity: number;
  safeModeLocked: boolean;
}

const BACKOFF_STEPS_MS = [1500, 3000, 6000, 10000] as const;
const MAX_SERVER_BUFFER = 500;
const INITIAL_FETCH_LIMIT = 300;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isServerLogEntry(value: unknown): value is ServerLogEntry {
  if (!isRecord(value)) return false;
  return (
    typeof value.seq === 'number' &&
    Number.isFinite(value.seq) &&
    typeof value.ts === 'string' &&
    typeof value.level === 'string' &&
    typeof value.logger === 'string' &&
    typeof value.tag === 'string' &&
    typeof value.message === 'string'
  );
}

function isServerLogsResponse(value: unknown): value is ServerLogsResponse {
  if (!isRecord(value)) return false;
  return (
    Array.isArray(value.items) &&
    value.items.every(isServerLogEntry) &&
    typeof value.latestSeq === 'number' &&
    typeof value.oldestSeq === 'number' &&
    typeof value.bufferSize === 'number' &&
    typeof value.bufferCapacity === 'number' &&
    typeof value.safeModeLocked === 'boolean'
  );
}

function mergeServerEntries(current: ServerLogEntry[], incoming: ServerLogEntry[]): ServerLogEntry[] {
  if (incoming.length === 0) return current;
  const bySeq = new Map<number, ServerLogEntry>();
  for (const item of current) bySeq.set(item.seq, item);
  for (const item of incoming) bySeq.set(item.seq, item);
  const merged = Array.from(bySeq.values()).sort((a, b) => b.seq - a.seq);
  return merged.length > MAX_SERVER_BUFFER ? merged.slice(0, MAX_SERVER_BUFFER) : merged;
}

function matchesServerFilter(entry: ServerLogEntry, filter: ServerLogFilter): boolean {
  switch (filter) {
    case 'notifications':
      return entry.tag === 'NOTIF-WATCH' || entry.logger.toLowerCase().includes('notif');
    case 'player':
      return entry.tag === 'WATCH-FETCH' || entry.logger.toLowerCase().includes('watch');
    case 'errors': {
      const lvl = entry.level.toUpperCase();
      return lvl === 'ERROR' || lvl === 'CRITICAL' || lvl === 'WARNING' || entry.tag === 'STREAM-ERR';
    }
    case 'all':
    default:
      return true;
  }
}

function formatServerLogLine(entry: ServerLogEntry): string {
  const tagPart = entry.tag ? ` [${entry.tag}]` : '';
  return `${entry.ts} [${entry.level.toUpperCase()}]${tagPart} ${entry.logger}: ${entry.message}`;
}

function useServerLogs(enabled: boolean) {
  const [entries, setEntries] = useState<ServerLogEntry[]>([]);
  const [status, setStatus] = useState<ServerConnectionStatus>('idle');
  const [latestSeq, setLatestSeq] = useState<number>(0);
  const [minVisibleSeq, setMinVisibleSeq] = useState<number>(0);
  const [safeModeLocked, setSafeModeLocked] = useState<boolean>(false);
  const [gapDetected, setGapDetected] = useState<boolean>(false);

  const eventSourceRef = useRef<EventSource | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const retryAttemptRef = useRef<number>(0);
  const restrictedRef = useRef<boolean>(false);
  const latestSeqRef = useRef<number>(0);

  const closeStream = useCallback((): void => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (eventSourceRef.current !== null) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
  }, []);

  const hydrate = useCallback(async (isActive: () => boolean): Promise<boolean> => {
    fetchAbortRef.current?.abort();
    const controller = new AbortController();
    fetchAbortRef.current = controller;

    try {
      const response = await fetch(`/api/logs?limit=${INITIAL_FETCH_LIMIT}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!isActive()) return false;
      if (response.status === 403) {
        restrictedRef.current = true;
        setStatus('restricted');
        setEntries([]);
        closeStream();
        return false;
      }
      if (!response.ok) {
        setStatus('reconnecting');
        return false;
      }
      const raw: unknown = await response.json();
      if (!isActive() || !isServerLogsResponse(raw)) return false;
      restrictedRef.current = false;
      if (raw.latestSeq > 0 && raw.latestSeq < latestSeqRef.current) {
        latestSeqRef.current = raw.latestSeq;
        setMinVisibleSeq(0);
        setEntries(mergeServerEntries([], raw.items));
      } else {
        latestSeqRef.current = Math.max(latestSeqRef.current, raw.latestSeq);
        setEntries((prev) => mergeServerEntries(prev, raw.items));
      }
      setLatestSeq(latestSeqRef.current);
      setSafeModeLocked(raw.safeModeLocked);
      return true;
    } catch (error: unknown) {
      if (error instanceof DOMException && error.name === 'AbortError') return false;
      if (isActive() && !restrictedRef.current) setStatus('reconnecting');
      return false;
    }
  }, [closeStream]);

  useEffect(() => {
    if (!enabled) {
      closeStream();
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
      retryAttemptRef.current = 0;
      setStatus('idle');
      return;
    }

    let disposed = false;
    const isActive = (): boolean => !disposed;

    const scheduleReconnect = (): void => {
      if (disposed || restrictedRef.current) return;
      closeStream();
      setStatus('reconnecting');
      const base = BACKOFF_STEPS_MS[Math.min(retryAttemptRef.current, BACKOFF_STEPS_MS.length - 1)];
      const jittered = Math.round(base * (0.8 + Math.random() * 0.4));
      retryAttemptRef.current += 1;
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        if (disposed || restrictedRef.current) return;
        void hydrate(isActive).then((ok) => {
          if (disposed || restrictedRef.current) return;
          if (ok) {
            connect();
          } else {
            scheduleReconnect();
          }
        });
      }, jittered);
    };

    const connect = (): void => {
      if (disposed || restrictedRef.current) return;
      closeStream();
      const since = latestSeqRef.current;
      const streamUrl = since > 0 ? `/api/logs/stream?since_seq=${encodeURIComponent(String(since))}` : '/api/logs/stream';
      const es = new EventSource(streamUrl);
      eventSourceRef.current = es;

      es.onopen = (): void => {
        if (disposed || restrictedRef.current || eventSourceRef.current !== es) return;
        retryAttemptRef.current = 0;
        setStatus('live');
      };

      es.addEventListener('log', (event: MessageEvent<string>): void => {
        if (disposed || eventSourceRef.current !== es) return;
        try {
          const parsed: unknown = JSON.parse(event.data);
          if (!isServerLogEntry(parsed)) return;
          latestSeqRef.current = Math.max(latestSeqRef.current, parsed.seq);
          setEntries((prev) => mergeServerEntries(prev, [parsed]));
          setLatestSeq(latestSeqRef.current);
        } catch {
          // Ignore malformed SSE payload
        }
      });

      es.addEventListener('safe_mode_sync', (): void => {
        if (disposed || eventSourceRef.current !== es) return;
        latestSeqRef.current = 0;
        setEntries([]);
        setMinVisibleSeq(0);
        setGapDetected(false);
        void hydrate(isActive);
      });

      es.addEventListener('gap_detected', (): void => {
        if (disposed || eventSourceRef.current !== es) return;
        setGapDetected(true);
      });

      es.onerror = (): void => {
        if (disposed || restrictedRef.current || eventSourceRef.current !== es) return;
        scheduleReconnect();
      };
    };

    restrictedRef.current = false;
    retryAttemptRef.current = 0;
    setStatus('connecting');
    void hydrate(isActive).then((ok) => {
      if (disposed || restrictedRef.current) return;
      if (ok) {
        connect();
      } else {
        scheduleReconnect();
      }
    });

    return () => {
      disposed = true;
      closeStream();
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
    };
  }, [enabled, closeStream, hydrate]);

  const visibleEntries = useMemo(
    () => entries.filter((entry) => entry.seq >= minVisibleSeq),
    [entries, minVisibleSeq]
  );

  const clearVisual = useCallback((): void => {
    setMinVisibleSeq((prev) => {
      const highest = entries.length > 0 ? entries[0].seq : 0;
      return Math.max(prev, latestSeq + 1, highest + 1);
    });
    setGapDetected(false);
  }, [entries, latestSeq]);

  const dismissGapBanner = useCallback((): void => {
    setGapDetected(false);
  }, []);

  return { entries: visibleEntries, status, latestSeq, safeModeLocked, gapDetected, clearVisual, dismissGapBanner };
}

export const RealtimeLogsView: React.FC = () => {
  const { logs, clearLogs, settings } = useAppStore();
  const isEn = settings?.language === 'en-US';
  const tLogs: any = translations[settings.language].realtimeLogs || {};
  const [logSource, setLogSource] = useState<LogSource>('client');
  const [serverFilter, setServerFilter] = useState<ServerLogFilter>('all');
  const [levelFilter, setLevelFilter] = useState<'all' | 'ai' | 'network' | 'dom' | 'warning' | 'error'>('all');
  const [viewMode, setViewMode] = useState<'cli' | 'cards'>('cli');
  const [search, setSearch] = useState('');
  const [copied, setCopied] = useState(false);
  const [autoScroll] = useState(true);
  const terminalTopRef = useRef<HTMLDivElement>(null);

  const serverLogs = useServerLogs(logSource === 'server');

  const filteredLogs = logs.filter(l => {
    const matchesLevel = levelFilter === 'all' || l.level === levelFilter;
    const matchesSearch =
      l.message.toLowerCase().includes(search.toLowerCase()) ||
      l.category.toLowerCase().includes(search.toLowerCase());
    return matchesLevel && matchesSearch;
  });

  const filteredServerLogs = useMemo(() => {
    const query = search.trim().toLowerCase();
    return serverLogs.entries.filter((entry) => {
      if (!matchesServerFilter(entry, serverFilter)) return false;
      if (!query) return true;
      return (
        entry.message.toLowerCase().includes(query) ||
        entry.logger.toLowerCase().includes(query) ||
        entry.tag.toLowerCase().includes(query) ||
        entry.level.toLowerCase().includes(query)
      );
    });
  }, [serverLogs.entries, serverFilter, search]);

  useEffect(() => {
    if (autoScroll && terminalTopRef.current) {
      terminalTopRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [logSource === 'client' ? filteredLogs.length : filteredServerLogs.length, autoScroll]);

  const handleCopyLogs = () => {
    const text =
      logSource === 'client'
        ? logs.map(l => `${l.message}`).join('\n')
        : filteredServerLogs.map(formatServerLogLine).join('\n');
    if (!text) return;
    void navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleExportLog = () => {
    if (logSource === 'server') {
      if (serverLogs.status === 'restricted') return;
      const link = document.createElement('a');
      link.href = '/api/logs/export';
      link.download = `imagex_server_${Date.now()}.log`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      return;
    }
    const text = logs
      .map(l => `[${l.timestamp}] [${l.level.toUpperCase()}] [${l.category}] ${l.message}`)
      .join('\n');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `imagex_terminal_${Date.now()}.log`;
    link.click();
  };

  const statusPill = (() => {
    switch (serverLogs.status) {
      case 'live':
        return { label: isEn ? 'Live' : 'Ao vivo', className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' };
      case 'restricted':
        return { label: isEn ? 'Restricted' : 'Restrito', className: 'bg-rose-500/15 text-rose-300 border-rose-500/30' };
      default:
        return { label: isEn ? 'Reconnecting' : 'Reconectando', className: 'bg-amber-500/15 text-amber-300 border-amber-500/30' };
    }
  })();

  return (
    <div className="p-3 sm:p-6 imagex-desktop-shell-container max-w-7xl mx-auto space-y-4 sm:space-y-6 min-w-0 max-w-full overflow-x-hidden">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 min-w-0 max-w-full">
        <div>
          <h1 className="text-lg sm:text-2xl font-extrabold text-slate-100 flex items-center gap-2">
            <Terminal size={22} className="text-cyan-400 shrink-0" />
            <span>{tLogs.title || 'Terminal de Logs em Tempo Real'}</span>
            {logSource === 'server' && (
              <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusPill.className}`}>
                <span className="h-1.5 w-1.5 rounded-full bg-current" />
                {statusPill.label}
              </span>
            )}
          </h1>
          <p className="text-xs text-slate-400 mt-0.5">
            {logSource === 'client'
              ? (tLogs.subtitle || 'Streaming ao vivo de comandos Playwright ({count} linhas salvas)').replace('{count}', String(logs.length))
              : (isEn
                  ? `Live local server logs (${filteredServerLogs.length} lines shown)`
                  : `Logs ao vivo do servidor local (${filteredServerLogs.length} linhas exibidas)`)}
          </p>
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto overflow-x-auto no-scrollbar">
          {/* Source Switcher: Cliente | Servidor */}
          <div role="tablist" aria-label={isEn ? 'Log source' : 'Origem dos logs'} className="flex items-center p-1 rounded-xl bg-surface-elevated border border-border shrink-0">
            <button
              type="button"
              role="tab"
              aria-selected={logSource === 'client'}
              onClick={() => setLogSource('client')}
              className={`px-2.5 py-1 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors ${
                logSource === 'client' ? 'bg-brand-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Terminal size={13} />
              <span>{isEn ? 'Client' : 'Cliente'}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={logSource === 'server'}
              onClick={() => setLogSource('server')}
              className={`px-2.5 py-1 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors ${
                logSource === 'server' ? 'bg-brand-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Server size={13} />
              <span>{isEn ? 'Server' : 'Servidor'}</span>
            </button>
          </div>

          {/* Mode Switcher */}
          <div className="flex items-center p-1 rounded-xl bg-surface-elevated border border-border shrink-0">
            <button
              onClick={() => setViewMode('cli')}
              className={`px-2.5 py-1 rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 transition-colors ${
                viewMode === 'cli' ? 'bg-brand-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200'
              }`}
              title={tLogs.cliModeTitle || "Console CLI View (Live Stream)"}
            >
              <Code size={13} />
              <span>Console CLI</span>
            </button>
            <button
              onClick={() => setViewMode('cards')}
              className={`px-2.5 py-1 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors ${
                viewMode === 'cards' ? 'bg-brand-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200'
              }`}
              title={tLogs.cardsModeTitle || "Formatted Cards View"}
            >
              <LayoutList size={13} />
              <span>{tLogs.formatted || "Formatted"}</span>
            </button>
          </div>

          <button
            onClick={handleCopyLogs}
            className="px-3 py-1.5 rounded-xl bg-surface-elevated hover:bg-surface-hover border border-border text-xs font-semibold text-slate-300 flex items-center justify-center gap-1.5 transition-colors shrink-0"
            title={isEn ? "Copy logs" : "Copiar todo o log"}
          >
            {copied ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
            <span>{copied ? (isEn ? 'Copied!' : 'Copiado!') : (isEn ? 'Copy' : 'Copiar')}</span>
          </button>
          <button
            onClick={handleExportLog}
            className="px-3 py-1.5 rounded-xl bg-surface-elevated hover:bg-surface-hover border border-border text-xs font-semibold text-slate-300 flex items-center justify-center gap-1.5 transition-colors shrink-0"
            title={isEn ? "Export .log file" : "Exportar arquivo .log"}
          >
            <Download size={13} />
            <span>.log</span>
          </button>
          <button
            onClick={logSource === 'client' ? clearLogs : serverLogs.clearVisual}
            className="px-3 py-1.5 rounded-xl bg-surface-elevated hover:bg-rose-950/40 border border-border text-xs font-semibold text-rose-400 flex items-center justify-center gap-1.5 transition-colors shrink-0"
            title={logSource === 'client' ? (isEn ? "Clear Terminal (Permanent)" : "Limpar Terminal (Permanente)") : (isEn ? "Clear view only" : "Limpar visual (não apaga arquivo)")}
          >
            <Trash2 size={13} />
            <span>{logSource === 'client' ? (isEn ? "Clear" : "Limpar") : (isEn ? "Clear view" : "Limpar visual")}</span>
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="glass-panel p-3 sm:p-4 rounded-2xl border border-border flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5 text-xs min-w-0 max-w-full">
        <div className="flex-1 relative min-w-0">
          <Search size={14} className="absolute left-3 top-2.5 text-slate-400" />
          <input
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder={logSource === 'client' ? (isEn ? 'Search terminal events...' : 'Pesquisar nos eventos do terminal...') : (isEn ? 'Search server logs ([NOTIF-WATCH], [WATCH-FETCH]...)' : 'Pesquisar nos logs do servidor ([NOTIF-WATCH], [WATCH-FETCH]...)')}
            className="w-full h-9 pl-9 pr-3 rounded-xl bg-surface-elevated border border-border text-slate-100 placeholder-slate-500 text-xs outline-none focus:border-brand-500 font-mono"
          />
        </div>

        {logSource === 'client' ? (
          <div className="flex items-center gap-1 p-1 rounded-xl bg-surface-elevated border border-border overflow-x-auto no-scrollbar touch-scroll shrink-0">
            {(['all', 'ai', 'network', 'dom', 'warning', 'error'] as const).map(lvl => (
              <button
                key={lvl}
                onClick={() => setLevelFilter(lvl)}
                className={`px-2.5 py-1 rounded-lg font-mono uppercase text-[10px] font-bold whitespace-nowrap transition-all ${
                  levelFilter === lvl ? 'bg-brand-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {lvl}
              </button>
            ))}
          </div>
        ) : (
          <div className="flex items-center gap-1 p-1 rounded-xl bg-surface-elevated border border-border overflow-x-auto no-scrollbar touch-scroll shrink-0">
            {(
              [
                ['all', isEn ? 'All' : 'Todos'],
                ['notifications', isEn ? 'Notifications' : 'Notificações'],
                ['player', 'Player/Watch'],
                ['errors', isEn ? 'Errors' : 'Erros'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setServerFilter(key)}
                className={`px-2.5 py-1 rounded-lg font-mono uppercase text-[10px] font-bold whitespace-nowrap transition-all ${
                  serverFilter === key ? 'bg-brand-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      {logSource === 'server' && serverLogs.gapDetected && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          <span>{isEn ? 'Older lines rotated out of the in-memory buffer. Use .log export for full history.' : 'Linhas mais antigas foram rotacionadas do buffer em memória. Use .log para exportar o histórico completo.'}</span>
          <button type="button" onClick={serverLogs.dismissGapBanner} className="font-bold underline hover:text-amber-100">OK</button>
        </div>
      )}

      {/* Centralized Terminal Display */}
      {logSource === 'server' ? (
        serverLogs.status === 'restricted' ? (
          <div className="media-stage-dark bg-black/95 rounded-3xl border border-rose-500/30 p-8 text-center text-sm text-rose-300">
            {isEn ? 'Server logs are restricted to local loopback access.' : 'Acesso aos logs do servidor restrito ao servidor local.'}
          </div>
        ) : viewMode === 'cli' ? (
          <div className="media-stage-dark bg-black/95 rounded-3xl border border-white/10 p-3 sm:p-5 font-mono text-[11px] sm:text-xs overflow-y-auto max-h-[580px] shadow-2xl touch-scroll min-h-[320px] flex flex-col space-y-1.5 border-t-2 border-t-emerald-500/60 leading-relaxed select-text">
            <div ref={terminalTopRef} />
            {filteredServerLogs.length > 0 ? (
              filteredServerLogs.map((entry) => {
                const lvl = entry.level.toUpperCase();
                const tone =
                  lvl === 'ERROR' || lvl === 'CRITICAL' || entry.tag === 'STREAM-ERR'
                    ? 'text-rose-400 font-semibold'
                    : lvl === 'WARNING'
                    ? 'text-amber-300'
                    : entry.tag === 'NOTIF-WATCH'
                    ? 'text-sky-300'
                    : entry.tag === 'WATCH-FETCH'
                    ? 'text-emerald-300'
                    : 'text-slate-200';
                return (
                  <div key={entry.seq} className={`hover:bg-white/5 px-2 py-0.5 rounded break-words ${tone}`}>
                    {formatServerLogLine(entry)}
                  </div>
                );
              })
            ) : (
              <div className="my-auto py-12 text-center text-slate-500 font-sans space-y-2">
                <Server size={32} className="mx-auto text-slate-600 opacity-60" />
                <p className="text-xs font-semibold text-slate-400">
                  {isEn ? 'Waiting for server log lines…' : 'Aguardando novas linhas de log do servidor…'}
                </p>
              </div>
            )}
          </div>
        ) : (
          <div className="media-stage-dark bg-zinc-950 rounded-3xl border border-white/10 p-3.5 sm:p-4 font-mono text-xs overflow-y-auto max-h-[580px] space-y-2 shadow-2xl touch-scroll min-h-[320px] flex flex-col">
            <div ref={terminalTopRef} />
            {filteredServerLogs.length > 0 ? (
              filteredServerLogs.map((entry) => {
                const lvl = entry.level.toUpperCase();
                const isErr = lvl === 'ERROR' || lvl === 'CRITICAL' || entry.tag === 'STREAM-ERR';
                return (
                  <div key={entry.seq} className="flex flex-col sm:flex-row sm:items-start gap-1.5 sm:gap-2.5 leading-relaxed hover:bg-white/5 p-2 rounded-xl transition-colors border-b border-white/5 sm:border-0">
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className="text-slate-500 text-[10px]">{entry.ts.slice(11, 19)}</span>
                      <span className={`text-[9px] px-1.5 py-0.5 rounded font-black uppercase ${isErr ? 'bg-rose-500/20 text-rose-400 border border-rose-500/40' : lvl === 'WARNING' ? 'bg-amber-500/20 text-amber-400 border border-amber-500/40' : 'bg-slate-800 text-slate-300'}`}>
                        {lvl}
                      </span>
                      {entry.tag && <span className="text-cyan-400 text-[10px] font-semibold">[{entry.tag}]</span>}
                      <span className="text-slate-400 text-[10px]">{entry.logger}</span>
                    </div>
                    <div className="text-slate-200 text-xs break-words min-w-0 flex-1">{entry.message}</div>
                  </div>
                );
              })
            ) : (
              <div className="my-auto py-12 text-center text-slate-500 font-sans space-y-2">
                <Server size={32} className="mx-auto text-slate-600 opacity-60" />
                <p className="text-xs font-semibold text-slate-400">{isEn ? 'No server log events yet.' : 'Nenhum evento do servidor registrado no momento.'}</p>
              </div>
            )}
          </div>
        )
      ) : viewMode === 'cli' ? (
        /* Pure Windows CLI Terminal Console Mode */
        <div className="media-stage-dark bg-black/95 rounded-3xl border border-white/10 p-3 sm:p-5 font-mono text-[11px] sm:text-xs overflow-y-auto max-h-[580px] shadow-2xl touch-scroll min-h-[320px] flex flex-col space-y-1.5 border-t-2 border-t-cyan-500/60 leading-relaxed select-text">
          <div ref={terminalTopRef} />
          {filteredLogs.length > 0 ? (
            filteredLogs.map((log) => {
              const msg = log.message;
              const isAi = log.level === 'ai' || msg.includes('Hypothesis') || msg.includes('AI') || msg.includes('[AI]');
              const isNet = log.level === 'network' || msg.includes('Navigating') || msg.includes('HTTP');
              const isDom = log.level === 'dom' || msg.includes('DOM') || msg.includes('Discovered');
              const isSuccess = msg.includes('aprovada') || msg.includes('salvo') || msg.includes('100%') || msg.includes('concluido') || msg.includes('success') || msg.includes('completed');
              const isWarn = log.level === 'warning' || log.level === 'error' || msg.includes('Rejeitado') || msg.includes('falha') || msg.includes('rejected') || msg.includes('failed');

              return (
                <div
                  key={log.id}
                  className="flex items-start gap-2 hover:bg-white/5 px-2 py-0.5 rounded transition-colors group"
                >
                  <span className="text-slate-600 select-none text-[10px] shrink-0 pt-0.5 font-mono">
                    {log.timestamp}
                  </span>
                  <span className="text-[10px] text-cyan-400/80 font-bold shrink-0 font-mono">
                    [{log.category}]
                  </span>
                  <div
                    className={`break-words break-all min-w-0 flex-1 font-mono ${
                      isWarn
                        ? 'text-rose-400 font-semibold'
                        : isSuccess
                        ? 'text-emerald-400 font-semibold'
                        : isAi
                        ? 'text-purple-300'
                        : isNet
                        ? 'text-cyan-300'
                        : isDom
                        ? 'text-amber-300'
                        : 'text-slate-200'
                    }`}
                  >
                    {msg}
                  </div>
                </div>
              );
            })
          ) : (
            <div className="my-auto py-12 text-center text-slate-500 font-sans space-y-2">
              <Terminal size={32} className="mx-auto text-slate-600 opacity-60" />
              <p className="text-xs font-semibold text-slate-400">{tLogs.terminalStandby || "Terminal standing by. No logs recorded."}</p>
              <p className="text-[10px] text-slate-600 font-mono">
                {tLogs.emptyTerminal || "Trigger an extraction to monitor live streaming commands line-by-line."}
              </p>
            </div>
          )}
        </div>
      ) : (
        /* Rich Structured Cards Mode */
        <div className="media-stage-dark bg-zinc-950 rounded-3xl border border-white/10 p-3.5 sm:p-4 font-mono text-xs overflow-y-auto max-h-[580px] space-y-2 shadow-2xl touch-scroll min-h-[320px] flex flex-col">
          <div ref={terminalTopRef} />
          {filteredLogs.length > 0 ? (
            filteredLogs.map(log => (
              <div
                key={log.id}
                className="flex flex-col sm:flex-row sm:items-start gap-1.5 sm:gap-2.5 leading-relaxed hover:bg-white/5 p-2 rounded-xl transition-colors border-b border-white/5 sm:border-0"
              >
                <div className="flex items-center gap-1.5 shrink-0">
                  <span className="text-slate-500 text-[10px]">{log.timestamp}</span>
                  <span
                    className={`text-[9px] px-1.5 py-0.5 rounded font-black uppercase ${
                      log.level === 'ai'
                        ? 'bg-accent-purple/20 text-accent-purple border border-accent-purple/40'
                        : log.level === 'network'
                        ? 'bg-brand-500/20 text-brand-400 border border-brand-500/40'
                        : log.level === 'dom'
                        ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40'
                        : log.level === 'warning'
                        ? 'bg-amber-500/20 text-amber-400 border border-amber-500/40'
                        : log.level === 'error'
                        ? 'bg-rose-500/20 text-rose-400 border border-rose-500/40'
                        : 'bg-slate-800 text-slate-300'
                    }`}
                  >
                    {log.level}
                  </span>
                  <span className="text-slate-400 text-[10px] font-semibold">[{log.category}]</span>
                </div>

                <div className="text-slate-200 text-xs break-words break-all min-w-0 flex-1 pl-1 sm:pl-0">
                  {log.message}
                </div>
              </div>
            ))
          ) : (
            <div className="my-auto py-12 text-center text-slate-500 font-sans space-y-2">
              <Terminal size={32} className="mx-auto text-slate-600 opacity-60" />
              <p className="text-xs font-semibold text-slate-400">Nenhum evento registrado no momento.</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
