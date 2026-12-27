import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Gamepad2,
  Info,
  Keyboard,
  Mouse,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import {
  desktopOverlayApi,
  type DesktopOverlayConfig,
  type DesktopOverlayConflictError,
} from '../../services/desktopOverlayApi';
import { useAppStore } from '../../store/useAppStore';
import { useClientPlatform } from '../../services/clientPlatform';

function formatKeyboardEventToBinding(e: KeyboardEvent): string | null {
  const rawKey = e.key;
  if (rawKey === 'Control' || rawKey === 'Shift' || rawKey === 'Alt' || rawKey === 'Meta') {
    return null;
  }

  const mods: string[] = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Win');

  let keyName: string | null = null;
  if (/^Key([A-Z])$/.test(e.code)) {
    keyName = e.code.slice(3);
  } else if (/^Digit([0-9])$/.test(e.code)) {
    keyName = e.code.slice(5);
  } else if (/^F([1-9]|1[0-2])$/.test(e.code)) {
    keyName = e.code;
  } else if (/^Numpad([0-9])$/.test(e.code)) {
    keyName = e.code;
  } else if (
    [
      'Space',
      'Tab',
      'Insert',
      'Delete',
      'Home',
      'End',
      'PageUp',
      'PageDown',
      'Backquote',
      'Minus',
      'Equal',
      'BracketLeft',
      'BracketRight',
      'Backslash',
      'Semicolon',
      'Quote',
      'Comma',
      'Period',
      'Slash',
    ].includes(e.code)
  ) {
    keyName = e.code;
  }

  if (!keyName) return null;
  return [...mods, keyName].join('+');
}

function formatMouseEventToBinding(e: MouseEvent): string | null {
  let btnName: string | null = null;
  if (e.button === 1) btnName = 'Mouse3';
  else if (e.button === 3) btnName = 'Mouse4';
  else if (e.button === 4) btnName = 'Mouse5';
  else return null; // Ignore left (0) & right (2) clicks so users can still click UI buttons

  const mods: string[] = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Win');
  return [...mods, btnName].join('+');
}

export const OverlayHotkeySettingsCard: React.FC = () => {
  const platform = useClientPlatform();
  const isWindowsDesktopApp = platform.id === 'windows_desktop_app';
  const language = useAppStore((s) => s.settings.language);
  const isEn = language === 'en-US';

  const [config, setConfig] = useState<DesktopOverlayConfig | null>(null);
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'conflict' | 'error';
    text: string;
  } | null>(null);

  const recordingRef = useRef(false);
  recordingRef.current = recording;

  const loadConfig = useCallback(async () => {
    if (!isWindowsDesktopApp) {
      setConfig(null);
      return;
    }
    try {
      const cfg = await desktopOverlayApi.getConfig();
      setConfig(cfg);
      if (cfg.conflict) {
        setFeedback({
          kind: 'conflict',
          text: (isEn ? cfg.conflictMessageEn : cfg.conflictMessagePt) ||
            (isEn
              ? `${cfg.binding} is already in use. Please choose another shortcut.`
              : `${cfg.binding} já está sendo usado. Escolha outro atalho.`),
        });
      }
    } catch {
      setConfig(null);
    }
  }, [isEn, isWindowsDesktopApp]);

  useEffect(() => {
    if (!isWindowsDesktopApp) return;
    void loadConfig();
  }, [loadConfig, isWindowsDesktopApp]);

  const applyCandidateBinding = useCallback(
    async (candidate: string) => {
      setRecording(false);
      setBusy(true);
      setFeedback(null);
      try {
        const probe = await desktopOverlayApi.testBinding(candidate);
        if (!probe.valid || probe.conflict) {
          setFeedback({
            kind: 'conflict',
            text: isEn ? probe.messageEn : probe.messagePt,
          });
          return;
        }
        const updated = await desktopOverlayApi.updateConfig({
          binding: probe.binding,
          enabled: true,
        });
        setConfig(updated);
        setFeedback({
          kind: 'ok',
          text: isEn
            ? `Shortcut updated to ${updated.binding} — no conflicts detected.`
            : `Atalho atualizado para ${updated.binding} — nenhum conflito detectado.`,
        });
      } catch (err: any) {
        const detail = err?.conflictDetail as DesktopOverlayConflictError | undefined;
        if (detail) {
          setFeedback({
            kind: 'conflict',
            text: isEn ? detail.messageEn : detail.messagePt,
          });
        } else {
          setFeedback({
            kind: 'error',
            text: isEn
              ? 'Could not save this shortcut. Try another key combination.'
              : 'Não foi possível salvar este atalho. Tente outra combinação.',
          });
        }
      } finally {
        setBusy(false);
      }
    },
    [isEn],
  );

  // Global keyboard + gamer mouse button capture while recording
  useEffect(() => {
    if (!recording) return;
    void desktopOverlayApi.setCaptureMode(true).catch(() => {});

    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setRecording(false);
        return;
      }
      const binding = formatKeyboardEventToBinding(e);
      if (binding) {
        void applyCandidateBinding(binding);
      }
    };

    const onMouseDown = (e: MouseEvent) => {
      const binding = formatMouseEventToBinding(e);
      if (!binding) return;
      e.preventDefault();
      e.stopPropagation();
      void applyCandidateBinding(binding);
    };

    const onMouseUpOrAux = (e: MouseEvent) => {
      if (e.button === 1 || e.button === 3 || e.button === 4) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mouseup', onMouseUpOrAux, true);
    window.addEventListener('auxclick', onMouseUpOrAux, true);
    return () => {
      void desktopOverlayApi.setCaptureMode(false).catch(() => {});
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('mouseup', onMouseUpOrAux, true);
      window.removeEventListener('auxclick', onMouseUpOrAux, true);
    };
  }, [recording, applyCandidateBinding]);

  const handleToggleEnabled = async () => {
    if (!config || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const updated = await desktopOverlayApi.updateConfig({ enabled: !config.enabled });
      setConfig(updated);
    } catch {
      setFeedback({
        kind: 'error',
        text: isEn ? 'Failed to update overlay setting.' : 'Falha ao atualizar a configuração do overlay.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleResetDefault = () => {
    void applyCandidateBinding(config?.defaultBinding || 'Alt+N');
  };

  const handleTestOverlay = async () => {
    setFeedback(null);
    try {
      const res = await desktopOverlayApi.preview();
      if (!res.ok) {
        if (res.reason === 'disabled') {
          setFeedback({
            kind: 'conflict',
            text: isEn
              ? 'Enable the in-game overlay switch first before testing it.'
              : 'Ative o overlay de jogos primeiro antes de testá-lo.',
          });
        } else {
          setFeedback({
            kind: 'error',
            text: isEn
              ? 'Could not open the overlay preview. Check overlay diagnostics and try again.'
              : 'Não foi possível abrir o overlay agora. Verifique o diagnóstico do overlay e tente novamente.',
          });
        }
      }
    } catch {
      // Ignore if running in browser preview
    }
  };

  if (!isWindowsDesktopApp || !config?.supported) {
    return null;
  }

  const currentBinding = config?.binding || 'Alt+N';
  const isMouseBind = config?.bindingType === 'mouse';

  return (
    <div
      data-overlay-hotkey-settings="true"
      className="rounded-2xl safe-surface-card border border-border p-4 space-y-3.5"
    >
      {/* Header + Enable Switch */}
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-1.5 flex-wrap">
            <Gamepad2 size={14} className="text-brand-400 shrink-0" aria-hidden="true" />
            <span>
              {isEn
                ? 'In-Game Notification & Music Overlay (Desktop)'
                : 'Overlay de Notificações e Música em Jogos (Desktop)'}
            </span>
            {config?.supported && config.enabled && (
              <span
                className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${
                  config.conflict
                    ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                    : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                }`}
              >
                {config.conflict
                  ? isEn
                    ? 'Conflict'
                    : 'Conflito'
                  : isEn
                    ? 'Active'
                    : 'Ativo'}
              </span>
            )}
          </div>
          <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
            {isEn
              ? 'Off by default. When enabled, press your shortcut only while inside a running game to open the Notification Center and control music without appearing on the Windows Desktop.'
              : 'Desativado por padrão. Quando ativado, o atalho só abre a Central de Notificações e o controle de música enquanto você estiver dentro de um jogo ativo — nunca sobre a área de trabalho do Windows.'}
          </p>
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={Boolean(config?.enabled)}
          aria-label={isEn ? 'Enable in-game overlay shortcut' : 'Ativar atalho do overlay em jogos'}
          disabled={busy || !config}
          onClick={() => void handleToggleEnabled()}
          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 ${
            config?.enabled ? 'bg-brand-600 border-brand-500' : 'bg-surface border-border'
          }`}
        >
          <span
            className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
              config?.enabled ? 'translate-x-5' : 'translate-x-1'
            }`}
          />
        </button>
      </div>

      {/* Keybind Display + Recorder Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 p-3 rounded-xl bg-surface border border-border">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="w-8 h-8 rounded-lg bg-brand-500/15 border border-brand-500/30 text-brand-300 flex items-center justify-center shrink-0">
            {isMouseBind ? <Mouse size={15} /> : <Keyboard size={15} />}
          </span>
          <div className="min-w-0">
            <div className="text-[10.5px] text-[var(--text-muted)] font-medium">
              {isEn ? 'Current shortcut (keyboard or mouse)' : 'Atalho atual (teclado ou mouse)'}
            </div>
            <div className="text-xs font-mono font-bold text-[var(--text-primary)] mt-0.5">
              {recording ? (
                <span className="text-brand-300 animate-pulse">
                  {isEn
                    ? 'Press any key combo or mouse side button… (Esc cancels)'
                    : 'Aperte uma combinação no teclado ou botão lateral do mouse… (Esc cancela)'}
                </span>
              ) : (
                <kbd className="px-2 py-0.5 rounded-md bg-surface-elevated border border-border text-xs font-mono">
                  {currentBinding}
                </kbd>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setFeedback(null);
              setRecording((r) => !r);
            }}
            data-record-overlay-keybind="true"
            className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-colors cursor-pointer disabled:opacity-50 ${
              recording
                ? 'bg-amber-500/20 border-amber-400/50 text-amber-200'
                : 'bg-brand-600 hover:bg-brand-500 border-brand-500 text-white'
            }`}
          >
            {recording
              ? isEn
                ? 'Cancel'
                : 'Cancelar'
              : isEn
                ? 'Change keybind'
                : 'Alterar atalho'}
          </button>

          {currentBinding !== 'Alt+N' && (
            <button
              type="button"
              disabled={busy || recording}
              onClick={handleResetDefault}
              className="px-2.5 py-1.5 rounded-xl text-xs font-semibold bg-surface-elevated border border-border text-[var(--text-secondary)] hover:text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
              title={isEn ? 'Reset to Alt+N' : 'Restaurar Alt+N'}
            >
              <RotateCcw size={12} />
              <span>Alt+N</span>
            </button>
          )}

          {config?.controllerReady && (
            <button
              type="button"
              disabled={busy || recording}
              onClick={() => void handleTestOverlay()}
              className="px-2.5 py-1.5 rounded-xl text-xs font-semibold bg-surface-elevated border border-border text-brand-300 hover:border-brand-500/40 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <Sparkles size={12} />
              <span>{isEn ? 'Test overlay' : 'Testar overlay'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Automatic Conflict Detection Feedback */}
      {feedback && (
        <div
          role={feedback.kind === 'conflict' || feedback.kind === 'error' ? 'alert' : 'status'}
          data-overlay-keybind-feedback={feedback.kind}
          className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-[11.5px] leading-relaxed ${
            feedback.kind === 'ok'
              ? 'bg-emerald-500/10 border-emerald-500/35 text-emerald-200'
              : 'bg-rose-500/10 border-rose-500/40 text-rose-200'
          }`}
        >
          {feedback.kind === 'ok' ? (
            <CheckCircle2 size={14} className="text-emerald-400 mt-0.5 shrink-0" />
          ) : (
            <AlertTriangle size={14} className="text-rose-400 mt-0.5 shrink-0" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Borderless Windowed Advisory (Valorant / Anti-cheat safe notice) */}
      <div
        data-borderless-advisory="true"
        className="flex items-start gap-2.5 rounded-xl bg-brand-500/8 border border-brand-500/25 px-3 py-2.5 text-[11px] leading-relaxed text-[var(--text-secondary)]"
      >
        <Info size={14} className="text-brand-400 mt-0.5 shrink-0" aria-hidden="true" />
        <div>
          <span className="font-bold text-[var(--text-primary)]">
            {isEn ? 'Tip for fullscreen games (e.g. Valorant): ' : 'Aviso para jogos em tela cheia (ex.: Valorant): '}
          </span>
          {isEn
            ? 'Set your game display mode to Borderless Windowed so the Notification Center slides smoothly on top of the game without minimizing it. Windows blocks native overlays over Exclusive Fullscreen (and ImageX never injects DLLs into games to stay 100% safe with anti-cheats).'
            : 'Configure o jogo para o modo Janela sem bordas (Borderless Windowed) para que a Central de Notificações apareça por cima do jogo sem minimizar. No modo Tela Cheia Exclusiva o Windows bloqueia sobreposições nativas (e o ImageX não injeta DLLs nos jogos para ser 100% seguro com anti-cheats).'}
        </div>
      </div>
    </div>
  );
};
