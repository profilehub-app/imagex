import React, { useEffect, useState } from 'react';
import { CheckCircle2, KeyRound, Loader2, LogIn, LogOut, ShieldAlert } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import {
  getPinterestSession,
  importPinterestCookies,
  isPinterestAuthError,
  isPinterestUrl,
  logoutPinterest,
  PinterestSessionStatus,
  startPinterestLogin,
} from '../../services/pinterestApi';

interface PinterestSessionBannerProps {
  url?: string;
  errorMessage?: string | null;
  onAuthenticated?: () => void;
  className?: string;
  variant?: 'banner' | 'pill';
  isEn?: boolean;
}

export const PinterestSessionBanner: React.FC<PinterestSessionBannerProps> = ({
  url,
  errorMessage,
  onAuthenticated,
  className = '',
  variant = 'banner',
  isEn: isEnProp,
}) => {
  const appLang = useAppStore((s) => s.settings.language);
  const isEn = isEnProp ?? appLang === 'en-US';
  const [session, setSession] = useState<PinterestSessionStatus | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [showCookieBox, setShowCookieBox] = useState(false);
  const [rawCookies, setRawCookies] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);

  const authRequired = isPinterestAuthError(errorMessage);
  const visible = isPinterestUrl(url) || authRequired;

  useEffect(() => {
    if (!visible) return;
    let active = true;
    getPinterestSession()
      .then((st) => {
        if (active) setSession(st);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [visible]);

  if (!visible) return null;

  const handleLogin = async () => {
    setActionError(null);
    setIsLoggingIn(true);
    try {
      const updated = await startPinterestLogin(180);
      setSession(updated);
      onAuthenticated?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Falha ao conectar conta Pinterest.');
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleImport = async () => {
    if (!rawCookies.trim()) return;
    setActionError(null);
    setIsLoggingIn(true);
    try {
      const updated = await importPinterestCookies(rawCookies.trim());
      setSession(updated);
      setRawCookies('');
      setShowCookieBox(false);
      onAuthenticated?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Cookies inválidos.');
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleLogout = async () => {
    setActionError(null);
    try {
      const updated = await logoutPinterest();
      setSession(updated);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Erro ao desconectar.');
    }
  };

  const authenticated = Boolean(session?.authenticated);

  const connectedText = `${isEn ? 'Pinterest connected' : 'Pinterest conectado'}${session?.username ? ` (@${session.username})` : ''}`;

  if (variant === 'pill') {
    if (authenticated) {
      return (
        <span
          className={`h-7 px-2.5 rounded-full border border-emerald-500/35 bg-emerald-500/15 text-emerald-200 text-[11px] font-semibold inline-flex items-center gap-1.5 shrink-0 ${className}`}
          title={session?.username ? `@${session.username}` : connectedText}
        >
          <CheckCircle2 size={12} className="text-emerald-400 shrink-0" />
          <span>{connectedText}</span>
        </span>
      );
    }
    return (
      <button
        type="button"
        onClick={handleLogin}
        disabled={isLoggingIn}
        className={`h-7 px-3 rounded-full bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shrink-0 ${className}`}
      >
        {isLoggingIn ? <Loader2 size={12} className="animate-spin" /> : <LogIn size={12} />}
        <span>{isLoggingIn ? (isEn ? 'Connecting...' : 'Conectando...') : (isEn ? 'Connect Pinterest' : 'Conectar Pinterest')}</span>
      </button>
    );
  }

  return (
    <div
      className={`mt-3 rounded-2xl border px-4 py-3 text-xs backdrop-blur-md transition-all ${
        authRequired
          ? 'border-amber-500/40 bg-amber-500/10 text-amber-100'
          : authenticated
          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-100'
          : 'border-rose-500/30 bg-rose-500/10 text-slate-200'
      } ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {authRequired ? (
            <ShieldAlert size={16} className="text-amber-400 shrink-0" />
          ) : authenticated ? (
            <CheckCircle2 size={16} className="text-emerald-400 shrink-0" />
          ) : (
            <LogIn size={16} className="text-rose-400 shrink-0" />
          )}
          <span className="font-semibold truncate">
            {authRequired
              ? (isEn ? 'Pinterest requires login for this content — connect your account to unlock full access' : 'Pinterest exigiu login para este conteúdo — conecte sua conta para liberar acesso total')
              : authenticated
              ? connectedText
              : (isEn ? 'Pinterest disconnected. Connect your account for full access:' : 'Pinterest desconectado. Conecte sua conta para liberar acesso total:')}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {!authenticated ? (
            <>
              <button
                type="button"
                onClick={handleLogin}
                disabled={isLoggingIn}
                className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 px-3 py-1.5 font-bold text-white transition-colors disabled:opacity-50"
              >
                {isLoggingIn ? <Loader2 size={14} className="animate-spin" /> : <LogIn size={14} />}
                <span>{isLoggingIn ? 'Aguardando login...' : 'Conectar Pinterest'}</span>
              </button>
              <button
                type="button"
                onClick={() => setShowCookieBox((v) => !v)}
                disabled={isLoggingIn}
                className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/5 hover:bg-white/10 px-2.5 py-1.5 font-semibold text-slate-200 transition-colors"
              >
                <KeyRound size={13} />
                <span>Cookies</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={handleLogout}
              className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/5 hover:bg-white/10 px-2.5 py-1.5 font-semibold text-slate-200 transition-colors"
            >
              <LogOut size={13} />
              <span>Desconectar</span>
            </button>
          )}
        </div>
      </div>

      {showCookieBox && !authenticated && (
        <div className="mt-3 space-y-2 border-t border-white/10 pt-2.5">
          <textarea
            value={rawCookies}
            onChange={(e) => setRawCookies(e.target.value)}
            rows={3}
            placeholder="Cole o header Cookie (csrftoken=...; _pinterest_sess=...), JSON do Cookie-Editor ou Netscape cookies.txt"
            className="w-full rounded-xl border border-white/15 bg-black/30 px-3 py-2 text-xs text-slate-100 placeholder-slate-400 outline-none focus:border-rose-400"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCookieBox(false)}
              className="rounded-lg px-2.5 py-1 text-slate-300 hover:text-white"
            >
              Cancelar
            </button>
            <button
              type="button"
              onClick={handleImport}
              disabled={isLoggingIn || !rawCookies.trim()}
              className="rounded-lg bg-rose-600 hover:bg-rose-500 px-3 py-1 font-bold text-white disabled:opacity-50"
            >
              Salvar Cookies
            </button>
          </div>
        </div>
      )}

      {actionError && <p className="mt-2 text-rose-300 font-medium">{actionError}</p>}
    </div>
  );
};
