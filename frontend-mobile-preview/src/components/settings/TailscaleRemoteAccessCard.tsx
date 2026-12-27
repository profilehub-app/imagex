import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Lock,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { renderQrSvgString } from '../../services/musicQrSvg';
import { useClientPlatform } from '../../services/clientPlatform';
import { translations } from '../../i18n/translations';

export interface TailscaleRemoteStatus {
  installed: boolean;
  connected: boolean;
  backend_state: string;
  serve_active: boolean;
  enabled_preference: boolean;
  url: string | null;
  dns_name: string | null;
  hostname: string | null;
  port: number;
  private_mode: boolean;
  download_url: string;
  action_url?: string | null;
  error?: string | null;
}

interface TailscaleRemoteAccessCardProps {
  variant?: 'settings' | 'music';
}

export const TailscaleRemoteAccessCard: React.FC<TailscaleRemoteAccessCardProps> = ({
  variant = 'settings',
}) => {
  const platform = useClientPlatform();
  const language = useAppStore((s) => s.settings?.language || 'pt-BR');
  const isEn = language === 'en-US';
  const notifT = (translations[language]?.notifications || translations['pt-BR']?.notifications) as Record<string, string | undefined>;

  const [status, setStatus] = useState<TailscaleRemoteStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [toggling, setToggling] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);

  const isLocalHost = platform.networkContext === 'loopback';
  const canShowQr = !platform.isMobile && isLocalHost;

  const fetchStatus = useCallback(async () => {
    setLoading(true);
    setRequestError(null);
    try {
      const res = await fetch('/api/remote-access/tailscale/status', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as TailscaleRemoteStatus;
      setStatus(previous => {
        if (
          data.connected && !data.serve_active &&
          previous?.dns_name === data.dns_name && previous?.action_url
        ) {
          return { ...data, action_url: previous.action_url };
        }
        return data;
      });
    } catch {
      setRequestError(
        isEn
          ? 'Could not query Tailscale status from the local server.'
          : 'Não foi possível consultar o status do Tailscale no servidor local.',
      );
    } finally {
      setLoading(false);
    }
  }, [isEn]);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  const handleToggle = async () => {
    if (!status || toggling || !status.installed || !status.connected || !isLocalHost) return;
    const nextEnabled = !status.serve_active;
    setToggling(true);
    setRequestError(null);
    try {
      const res = await fetch('/api/remote-access/tailscale/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: nextEnabled, port: status.port || 8100 }),
      });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const errJson = (await res.json()) as { detail?: string };
          if (errJson?.detail) msg = errJson.detail;
        } catch {
          // keep HTTP status fallback
        }
        throw new Error(msg);
      }
      const updated = (await res.json()) as TailscaleRemoteStatus;
      setStatus(updated);
      if (updated.serve_active && updated.url) {
        setShowQr(true);
      }
    } catch (err) {
      setRequestError(
        err instanceof Error && err.message
          ? err.message
          : isEn
            ? 'Failed to update Tailscale Serve.'
            : 'Falha ao atualizar o Tailscale Serve.',
      );
    } finally {
      setToggling(false);
    }
  };

  const handleCopy = async () => {
    if (!status?.url) return;
    try {
      await navigator.clipboard.writeText(status.url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback: select readonly input
      setCopied(false);
    }
  };

  const qrDataUrl = useMemo(() => {
    if (!status?.url || !showQr) return null;
    try {
      const svg = renderQrSvgString(status.url, { fg: '#0f172a', bg: '#ffffff', sizePx: 168 });
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    } catch {
      return null;
    }
  }, [status?.url, showQr]);

  const statusBadge = useMemo(() => {
    if (loading && !status) {
      return {
        label: isEn ? 'Checking...' : 'Verificando...',
        cls: 'border-[var(--tl-border,rgba(148,163,184,0.22))] bg-[var(--tl-surface,rgba(15,23,42,0.5))] text-[var(--tl-text-muted,#94a3b8)]',
      };
    }
    if (!status?.installed) {
      return {
        label: isEn ? 'Tailscale not detected' : 'Tailscale não detectado',
        cls: 'border-amber-500/35 bg-amber-500/10 text-amber-300',
      };
    }
    if (!status.connected) {
      return {
        label: isEn ? 'Sign in to Tailscale' : 'Conecte o Tailscale',
        cls: 'border-amber-500/35 bg-amber-500/10 text-amber-300',
      };
    }
    if (isLocalHost && status.action_url && !status.serve_active) {
      return {
        label: isEn ? 'Authorization required' : 'Falta autorizar',
        cls: 'border-amber-500/35 bg-amber-500/10 text-amber-300',
      };
    }
    if (status.serve_active) {
      return {
        label: isEn ? 'Active' : 'Ativo',
        cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
      };
    }
    return {
      label: isEn ? 'Disabled' : 'Desativado',
      cls: 'border-[var(--tl-border,rgba(148,163,184,0.24))] bg-[var(--tl-surface,rgba(15,23,42,0.55))] text-[var(--tl-text-secondary,#94a3b8)]',
    };
  }, [loading, status, isEn, isLocalHost]);

  const containerCls =
    variant === 'settings'
      ? 'glass-panel p-4 sm:p-6 rounded-3xl border border-[var(--tl-border,rgba(148,163,184,0.2))] space-y-4'
      : 'rounded-2xl p-4 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.16))] space-y-3.5';

  const canToggle = Boolean(status?.installed && status?.connected && isLocalHost && !toggling);
  const setupUrl = isLocalHost && !status?.serve_active ? status?.action_url : null;
  const errorMessage = requestError || status?.error || null;

  return (
    <section className={containerCls} aria-label={isEn ? 'Remote Access (Mobile / Tailscale)' : 'Acesso Remoto (Celular / Tailscale)'}>
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="h-10 w-10 rounded-2xl shrink-0 inline-flex items-center justify-center border border-[var(--tl-accent-border,rgba(56,189,248,0.35))] bg-[var(--tl-accent-soft,rgba(56,189,248,0.14))] text-[var(--tl-accent-text-strong,#7dd3fc)]">
            <Smartphone size={18} aria-hidden="true" />
          </div>
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-extrabold text-[var(--tl-text-primary,var(--text-primary,#f1f5f9))]">
                {isEn ? 'Remote Access (Mobile / Tailscale)' : 'Acesso Remoto (Celular / Tailscale)'}
              </h3>
              <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${statusBadge.cls}`}>
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    status?.serve_active ? 'bg-emerald-400' : status?.installed && !status.connected ? 'bg-amber-400' : 'bg-current opacity-60'
                  }`}
                />
                {statusBadge.label}
              </span>
            </div>
            <p className="text-xs leading-relaxed text-[var(--tl-text-secondary,var(--text-secondary,#94a3b8))]">
              {isEn
                ? 'Fixed private HTTPS link for your iPhone or Android (PWA or app). Only devices signed into your Tailscale account can reach it.'
                : 'Link HTTPS privado e fixo para conectar seu iPhone ou Android (PWA ou app). Apenas dispositivos na sua conta Tailscale conseguem acessar.'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void fetchStatus()}
            disabled={loading || toggling}
            aria-label={isEn ? 'Refresh Tailscale status' : 'Atualizar status do Tailscale'}
            title={isEn ? 'Refresh status' : 'Atualizar status'}
            className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--tl-border,rgba(148,163,184,0.22))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] disabled:opacity-50 cursor-pointer transition-colors"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
          </button>

          {status?.installed && (
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(status.serve_active)}
              aria-label={
                status.serve_active
                  ? isEn ? 'Disable Tailscale HTTPS link' : 'Desativar link HTTPS Tailscale'
                  : isEn ? 'Enable Tailscale HTTPS link' : 'Ativar link HTTPS Tailscale'
              }
              disabled={!canToggle || Boolean(setupUrl)}
              onClick={() => void handleToggle()}
              className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                status.serve_active
                  ? 'bg-emerald-500/80 border-emerald-400/70'
                  : 'bg-[var(--tl-bg,#0b0f19)] border-[var(--tl-border-strong,rgba(148,163,184,0.3))]'
              }`}
            >
              <span
                className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                  status.serve_active ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          )}
        </div>
      </div>

      {/* Not installed CTA */}
      {status && !status.installed && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-500/25 bg-amber-500/5 p-3">
          <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] flex-1 min-w-[200px]">
            {isEn
              ? 'Install Tailscale on this PC and on your phone (iPhone or Android) to get an automatic private HTTPS address that never changes.'
              : 'Instale o Tailscale neste PC e no seu celular (iPhone ou Android) para ter um endereço HTTPS privado que nunca muda.'}
          </p>
          <a
            href={status.download_url || 'https://tailscale.com/download'}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl bg-[var(--tl-accent,#38bdf8)] px-3.5 text-xs font-bold text-[var(--tl-accent-contrast,#0b0f19)] hover:opacity-90 transition-opacity"
          >
            <Download size={14} aria-hidden="true" />
            {isEn ? 'Download Tailscale' : 'Baixar Tailscale'}
          </a>
        </div>
      )}

      {/* Installed but not signed in */}
      {status && status.installed && !status.connected && (
        <div className="rounded-2xl border border-amber-500/25 bg-amber-500/5 p-3 text-xs text-[var(--tl-text-secondary,#94a3b8)]">
          {isEn
            ? `Tailscale is installed (${status.backend_state}), but not connected yet. Open the Tailscale app in your system tray, sign in, and click refresh.`
            : `O Tailscale está instalado (${status.backend_state}), mas ainda não está conectado. Abra o Tailscale na bandeja do Windows, faça login e clique em atualizar.`}
        </div>
      )}

      {/* Fixed URL + Copy + QR Code */}
      {status?.installed && status.connected && status.serve_active && status.url && (
        <div className="space-y-3 pt-1">
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <Lock
                size={13}
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-emerald-400"
              />
              <input
                type="text"
                readOnly
                value={status.url}
                onFocus={(e) => e.currentTarget.select()}
                aria-label={isEn ? 'Tailscale private HTTPS URL' : 'URL HTTPS privada do Tailscale'}
                className="h-10 w-full rounded-xl border border-[var(--tl-border-strong,rgba(148,163,184,0.26))] bg-[var(--tl-bg,#0b0f19)] pl-8 pr-3 font-mono text-xs text-[var(--tl-text-primary,#f1f5f9)] focus:border-[var(--tl-accent-border,#38bdf8)] focus:outline-none"
              />
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface,rgba(15,23,42,0.65))] px-3.5 text-xs font-bold text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] cursor-pointer transition-colors"
              >
                {copied ? <Check size={14} className="text-emerald-400" aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                <span>{copied ? (isEn ? 'Copied!' : 'Copiado!') : (isEn ? 'Copy link' : 'Copiar link')}</span>
              </button>

              {canShowQr && (
                <button
                  type="button"
                  onClick={() => setShowQr((prev) => !prev)}
                  aria-expanded={showQr}
                  className={`inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border px-3 text-xs font-bold cursor-pointer transition-colors ${
                    showQr
                      ? 'border-[var(--tl-accent-border,rgba(56,189,248,0.5))] bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] text-[var(--tl-accent-text-strong,#7dd3fc)]'
                      : 'border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]'
                  }`}
                >
                  <QrCode size={14} aria-hidden="true" />
                  <span>QR Code</span>
                </button>
              )}
            </div>
          </div>

          {platform.isMobile && platform.networkContext === 'lan_http' && notifT?.tailscaleLanHint && (
            <p className="text-xs leading-relaxed text-[var(--tl-text-secondary,#94a3b8)]">
              {notifT.tailscaleLanHint}
            </p>
          )}

          {canShowQr && showQr && qrDataUrl && (
            <div className="flex flex-col sm:flex-row items-center gap-4 rounded-2xl border border-[var(--tl-border,rgba(148,163,184,0.18))] bg-[var(--tl-bg,#0b0f19)]/80 p-4">
              <div className="rounded-xl bg-white p-2 shadow-sm shrink-0">
                <img
                  src={qrDataUrl}
                  alt={isEn ? 'QR Code for Tailscale HTTPS link' : 'QR Code do link HTTPS Tailscale'}
                  width={156}
                  height={156}
                  className="block rounded-md"
                />
              </div>
              <div className="space-y-1.5 text-center sm:text-left">
                <p className="text-xs font-bold text-[var(--tl-text-primary,#f1f5f9)]">
                  {isEn ? 'Scan with your iPhone or Android' : 'Escaneie no iPhone ou Android'}
                </p>
                <p className="text-xs leading-relaxed text-[var(--tl-text-secondary,#94a3b8)]">
                  {isEn
                    ? 'On iPhone, open in Safari and add to Home Screen. On Android, install as a PWA in Chrome or scan this QR Code inside the IMAGEX APK (Settings → PC Server). Because this Tailscale domain never changes, your offline downloads stay preserved permanently.'
                    : 'No iPhone, abra no Safari e adicione à Tela de Início. No Android, instale o PWA pelo Chrome ou escaneie este QR Code direto no APK do IMAGEX (Configurações → Servidor do PC). Como esse domínio Tailscale nunca muda, seus downloads offline ficam preservados permanentemente.'}
                </p>
                {!status.serve_active && (
                  <p className="text-[11px] font-semibold text-amber-300">
                    {isEn
                      ? 'Turn the switch on above before scanning so port 8100 is routed.'
                      : 'Ative o switch acima antes de escanear para liberar a rota HTTPS.'}
                  </p>
                )}
              </div>
            </div>
          )}

          {!isLocalHost && (
            <p className="text-[11px] text-[var(--tl-text-muted,#94a3b8)]">
              {isEn
                ? 'For security, enabling or disabling Tailscale Serve can only be toggled directly on the host PC.'
                : 'Por segurança, ativar ou desativar o Tailscale Serve só pode ser feito diretamente no computador host.'}
            </p>
          )}
        </div>
      )}

      {setupUrl && (
        <div className="rounded-2xl border border-amber-500/25 bg-amber-500/5 p-3 space-y-2">
          <p role="status" className="text-xs leading-relaxed text-[var(--tl-text-secondary,var(--text-secondary,#94a3b8))]">
            {isEn
              ? 'On the Tailscale page, leave Funnel unchecked and enable HTTPS only to keep ImageX private. Then return here and finish setup.'
              : 'Na página do Tailscale, deixe o Funnel desmarcado e ative só o HTTPS para manter o ImageX privado. Depois, volte aqui e conclua a configuração.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <a
              href={setupUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-[var(--tl-accent,#38bdf8)] px-3 text-xs font-bold text-[var(--tl-accent-contrast,#0b0f19)] hover:opacity-90"
            >
              {isEn ? 'Open Tailscale' : 'Abrir Tailscale'}
              <ExternalLink size={12} aria-hidden="true" />
            </a>
            <button
              type="button"
              onClick={() => void handleToggle()}
              disabled={!canToggle || loading}
              aria-busy={toggling}
              className="inline-flex min-h-[40px] items-center rounded-xl border border-[var(--tl-border)] px-3 text-xs font-bold text-[var(--tl-text-primary)] hover:bg-[var(--tl-surface-hover)] disabled:opacity-50"
            >
              {toggling
                ? isEn ? 'Checking…' : 'Verificando…'
                : isEn ? 'Finish setup' : 'Concluir configuração'}
            </button>
          </div>
        </div>
      )}

      {errorMessage && (
        <div role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
          <p className="break-words">{errorMessage}</p>
        </div>
      )}

      {/* Privacy footer */}
      <div className="flex items-center gap-2 text-[11px] text-[var(--tl-text-muted,var(--text-muted,#94a3b8))] pt-0.5">
        <ShieldCheck size={13} className="text-emerald-400 shrink-0" aria-hidden="true" />
        <span>
          {isEn
            ? 'Private mode (tailscale serve): never exposed to the public internet. Restores automatically when IMAGEX starts with Windows.'
            : 'Modo privado (tailscale serve): nunca exposto à internet pública. Restaura automaticamente quando o IMAGEX inicia com o Windows.'}
        </span>
      </div>
    </section>
  );
};
