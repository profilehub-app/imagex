import React, { useEffect, useRef, useState } from 'react';
import { version as appVersion } from '../../../package.json';
import {
  Sparkles,
  Download,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  ExternalLink,
  Clock,
  EyeOff,
  Terminal,
  ChevronDown,
  ChevronUp,
  X,
  Zap,
  ArrowRight,
  ShieldCheck
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { translations } from '../../i18n/translations';
import { isAndroidEmbeddedApp } from '../../services/apiBase';

export const UpdateModal: React.FC = () => {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const logScrollRef = useRef<HTMLDivElement | null>(null);

  const {
    updateModalOpen,
    setUpdateModalOpen,
    updateInfo,
    updateStatus,
    isApplyingUpdate,
    applyAppUpdate,
    dismissUpdate,
    remindUpdateLater,
    settings
  } = useAppStore();

  const [showLogs, setShowLogs] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);

  const lang = settings.language || 'pt-BR';
  const t = (translations[lang]?.updater || translations['pt-BR']?.updater) as any;
  const isEn = lang === 'en-US';

  // Synchronize native <dialog> with React state
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (updateModalOpen && !dialog.open) {
      dialog.showModal();
    } else if (!updateModalOpen && dialog.open) {
      dialog.close();
    }
  }, [updateModalOpen]);

  // Handle native Cancel / Escape
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleCancel = (e: Event) => {
      if (isApplyingUpdate) {
        // Prevent dismissal while an update is actively running
        e.preventDefault();
      } else {
        remindUpdateLater();
      }
    };

    dialog.addEventListener('cancel', handleCancel);
    return () => dialog.removeEventListener('cancel', handleCancel);
  }, [isApplyingUpdate, remindUpdateLater]);

  // Auto-scroll logs to bottom as they arrive
  useEffect(() => {
    if (logScrollRef.current) {
      logScrollRef.current.scrollTop = logScrollRef.current.scrollHeight;
    }
  }, [updateStatus?.logs]);

  // Countdown when update completes
  useEffect(() => {
    if (updateStatus?.status === 'completed' && countdown === null) {
      setCountdown(3);
      const interval = setInterval(() => {
        setCountdown((prev) => {
          if (prev !== null && prev <= 1) {
            clearInterval(interval);
            return 0;
          }
          return prev !== null ? prev - 1 : null;
        });
      }, 1000);
      return () => clearInterval(interval);
    }
  }, [updateStatus?.status, countdown]);

  if (!updateModalOpen && !isApplyingUpdate) return null;

  const currentVersion = updateInfo?.current_version || appVersion;
  const latestVersion = updateInfo?.latest_version || appVersion;
  const releaseName = updateInfo?.release_name || `IMAGEX ${latestVersion}`;
  const releaseNotes = updateInfo?.release_notes || '';
  const publishedDate = updateInfo?.published_at
    ? new Date(updateInfo.published_at).toLocaleDateString(isEn ? 'en-US' : 'pt-BR', {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      })
    : '';

  const progress = updateStatus?.progress || 0;
  const isAndroid = isAndroidEmbeddedApp();
  const isFrozenExe = Boolean(updateInfo?.is_frozen);
  const androidT = (translations[lang]?.androidServer || translations['pt-BR']?.androidServer) as Record<string, string>;
  const isAndroidApk = isAndroid && updateInfo?.android_update_mode === 'apk';
  const defaultUpdatingMsg = isAndroid
    ? androidT.androidUpdateSubtitle
    : isFrozenExe
      ? (isEn ? 'Downloading executable and preparing automatic restart.' : 'Baixando executável e preparando reinício automático.')
      : t.updatingSubtitle;
  const statusMsg = updateStatus?.message || defaultUpdatingMsg;
  const isCompleted = updateStatus?.status === 'completed';
  const isError = updateStatus?.status === 'error';
  const checklistSteps = isAndroid
    ? isAndroidApk
      ? [
          { threshold: 10, label: androidT.androidStepDownload },
          { threshold: 95, label: androidT.androidApkStepInstall },
        ]
      : [
          { threshold: 10, label: androidT.androidStepDownload },
          { threshold: 74, label: androidT.androidStepExtract },
          { threshold: 95, label: androidT.androidStepApply },
        ]
    : isFrozenExe
      ? [
          { threshold: 15, label: isEn ? 'Download new executable' : 'Download do novo executável' },
          { threshold: 90, label: isEn ? 'Executable integrity check' : 'Validação de integridade do arquivo' },
          { threshold: 92, label: isEn ? 'In-place update & automatic restart' : 'Atualização no arquivo atual e reinício automático' },
        ]
      : [
          { threshold: 25, label: isEn ? 'GitHub Source Synchronization' : 'Sincronização com repositório GitHub' },
          { threshold: 65, label: isEn ? 'Environment & Dependencies Validation' : 'Validação de Dependências' },
          { threshold: 90, label: isEn ? 'Frontend Production Build (Vite)' : 'Compilação de Produção (Vite)' },
          { threshold: 100, label: isEn ? 'Ready & Safe Reload' : 'Finalização & Reinicialização' },
        ];

  // XSS-safe inline Markdown parser (bold, italic, code, strikethrough, safe links)
  const renderInlineMarkdown = (text: string, keyPrefix: string): React.ReactNode[] => {
    const nodes: React.ReactNode[] = [];
    const tokenRegex = /(`[^`]+`|\[[^\]]+\]\([^\s)]+\)|\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|\*[^*\s](?:[^*]*[^*\s])?\*|_[^_\s](?:[^_]*[^_\s])?_)/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    let partIdx = 0;

    while ((match = tokenRegex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        nodes.push(text.slice(lastIndex, match.index));
      }
      const token = match[0];
      const key = `${keyPrefix}-${partIdx++}`;

      if (token.startsWith('`') && token.endsWith('`')) {
        nodes.push(
          <code key={key} className="px-1.5 py-0.5 mx-0.5 rounded bg-slate-800/90 border border-border/70 font-mono text-[11px] text-brand-300">
            {token.slice(1, -1)}
          </code>
        );
      } else if (token.startsWith('[')) {
        const linkMatch = /^\[([^\]]+)\]\(([^\s)]+)\)$/.exec(token);
        if (linkMatch) {
          const label = linkMatch[1];
          const url = linkMatch[2];
          const isSafe = /^(https?:\/\/|mailto:)/i.test(url);
          if (isSafe) {
            nodes.push(
              <a key={key} href={url} target="_blank" rel="noreferrer" className="text-brand-400 hover:text-brand-300 underline underline-offset-2 decoration-brand-500/50 transition-colors">
                {renderInlineMarkdown(label, key)}
              </a>
            );
          } else {
            nodes.push(label);
          }
        } else {
          nodes.push(token);
        }
      } else if ((token.startsWith('**') && token.endsWith('**')) || (token.startsWith('__') && token.endsWith('__'))) {
        nodes.push(
          <strong key={key} className="font-bold text-slate-100">
            {renderInlineMarkdown(token.slice(2, -2), key)}
          </strong>
        );
      } else if (token.startsWith('~~') && token.endsWith('~~')) {
        nodes.push(
          <del key={key} className="line-through text-slate-500">
            {renderInlineMarkdown(token.slice(2, -2), key)}
          </del>
        );
      } else if ((token.startsWith('*') && token.endsWith('*')) || (token.startsWith('_') && token.endsWith('_'))) {
        nodes.push(
          <em key={key} className="italic text-slate-200">
            {renderInlineMarkdown(token.slice(1, -1), key)}
          </em>
        );
      } else {
        nodes.push(token);
      }

      lastIndex = tokenRegex.lastIndex;
    }

    if (lastIndex < text.length) {
      nodes.push(text.slice(lastIndex));
    }
    return nodes;
  };

  // Full XSS-safe Markdown renderer for release notes (headings, bold/italic, code, lists, dividers, blockquotes, links)
  const renderFormattedNotes = (raw: string) => {
    if (!raw) {
      return (
        <p className="text-xs text-slate-400 italic">
          {isEn ? 'No release notes provided.' : 'Nenhuma nota de lançamento informada.'}
        </p>
      );
    }

    const lines = raw.replace(/\r\n?/g, '\n').split('\n');
    const elements: React.ReactNode[] = [];
    let inCodeBlock = false;
    let codeLines: string[] = [];
    let codeStartIdx = 0;

    lines.forEach((line, idx) => {
      const trimmed = line.trim();

      if (trimmed.startsWith('```')) {
        if (!inCodeBlock) {
          inCodeBlock = true;
          codeLines = [];
          codeStartIdx = idx;
        } else {
          elements.push(
            <pre key={`code-${codeStartIdx}`} className="my-2 p-3 rounded-xl bg-black/70 border border-border/70 font-mono text-[11px] text-emerald-300 overflow-x-auto leading-relaxed select-text">
              <code>{codeLines.join('\n')}</code>
            </pre>
          );
          inCodeBlock = false;
          codeLines = [];
        }
        return;
      }

      if (inCodeBlock) {
        codeLines.push(line);
        return;
      }

      if (!trimmed) {
        elements.push(<div key={`sp-${idx}`} className="h-1.5" />);
        return;
      }

      if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        elements.push(<div key={`hr-${idx}`} className="my-3 h-px bg-gradient-to-r from-transparent via-border to-transparent" />);
        return;
      }

      if (trimmed.startsWith('#### ')) {
        elements.push(
          <h5 key={`h4-${idx}`} className="text-[11px] font-bold text-slate-200 mt-2 mb-0.5">
            {renderInlineMarkdown(trimmed.slice(5), `h4-${idx}`)}
          </h5>
        );
        return;
      }
      if (trimmed.startsWith('### ')) {
        elements.push(
          <h4 key={`h3-${idx}`} className="text-xs font-bold text-brand-300 mt-3 mb-1 flex items-center gap-1.5">
            <Zap size={12} className="text-brand-400 shrink-0" />
            <span>{renderInlineMarkdown(trimmed.slice(4), `h3-${idx}`)}</span>
          </h4>
        );
        return;
      }
      if (trimmed.startsWith('## ')) {
        elements.push(
          <h3 key={`h2-${idx}`} className="text-sm font-extrabold text-slate-100 mt-3.5 mb-1.5 border-b border-border/60 pb-1">
            {renderInlineMarkdown(trimmed.slice(3), `h2-${idx}`)}
          </h3>
        );
        return;
      }
      if (trimmed.startsWith('# ')) {
        elements.push(
          <h2 key={`h1-${idx}`} className="text-base font-extrabold text-brand-400 mt-2 mb-2 tracking-tight">
            {renderInlineMarkdown(trimmed.slice(2), `h1-${idx}`)}
          </h2>
        );
        return;
      }
      if (trimmed.startsWith('> ')) {
        elements.push(
          <blockquote key={`bq-${idx}`} className="my-1.5 pl-3 py-1 border-l-2 border-brand-500/60 bg-brand-500/5 rounded-r-lg text-xs text-slate-300 leading-relaxed">
            {renderInlineMarkdown(trimmed.slice(2), `bq-${idx}`)}
          </blockquote>
        );
        return;
      }

      const bulletMatch = /^(\s*)[-*]\s+(.+)$/.exec(line);
      if (bulletMatch) {
        const indentLevel = Math.min(3, Math.floor(bulletMatch[1].replace(/\t/g, '  ').length / 2));
        elements.push(
          <div
            key={`ul-${idx}`}
            className="flex items-start gap-2 text-xs text-slate-300 py-0.5 leading-relaxed"
            style={{ marginLeft: `${4 + indentLevel * 14}px` }}
          >
            <span className={`w-1.5 h-1.5 rounded-full mt-1.5 shrink-0 ${indentLevel > 0 ? 'bg-slate-500' : 'bg-brand-500'}`} />
            <span className="min-w-0 break-words">{renderInlineMarkdown(bulletMatch[2], `ul-${idx}`)}</span>
          </div>
        );
        return;
      }

      const orderedMatch = /^(\s*)(\d+)\.\s+(.+)$/.exec(line);
      if (orderedMatch) {
        const indentLevel = Math.min(3, Math.floor(orderedMatch[1].replace(/\t/g, '  ').length / 2));
        elements.push(
          <div
            key={`ol-${idx}`}
            className="flex items-start gap-2 text-xs text-slate-300 py-0.5 leading-relaxed"
            style={{ marginLeft: `${4 + indentLevel * 14}px` }}
          >
            <span className="font-mono text-[10px] font-bold text-brand-300 bg-brand-500/15 border border-brand-500/30 rounded px-1 min-w-[18px] text-center mt-0.5 shrink-0 tabular-nums">
              {orderedMatch[2]}
            </span>
            <span className="min-w-0 break-words">{renderInlineMarkdown(orderedMatch[3], `ol-${idx}`)}</span>
          </div>
        );
        return;
      }

      elements.push(
        <p key={`p-${idx}`} className="text-xs text-slate-300 leading-relaxed py-0.5 break-words">
          {renderInlineMarkdown(trimmed, `p-${idx}`)}
        </p>
      );
    });

    if (inCodeBlock && codeLines.length > 0) {
      elements.push(
        <pre key={`code-unclosed-${codeStartIdx}`} className="my-2 p-3 rounded-xl bg-black/70 border border-border/70 font-mono text-[11px] text-emerald-300 overflow-x-auto leading-relaxed select-text">
          <code>{codeLines.join('\n')}</code>
        </pre>
      );
    }

    return elements;
  };

  return (
    <dialog
      ref={dialogRef}
      id="imagex-update-dialog"
      aria-labelledby="update-dialog-title"
      closedby={isApplyingUpdate ? 'none' : 'any'}
      className="m-auto fixed inset-0 z-50 p-0 bg-transparent backdrop:bg-black/80 backdrop:backdrop-blur-md max-w-xl w-[92vw] rounded-3xl outline-none border-0 shadow-2xl overflow-hidden"
      style={{
        overscrollBehavior: 'contain'
      }}
    >
      <div className="bg-slate-950/95 border border-brand-500/30 rounded-3xl shadow-glow-brand flex flex-col max-h-[85vh] text-slate-100 overflow-hidden">
        {/* Modal Header */}
        <div className="p-5 sm:p-6 border-b border-border/60 bg-gradient-to-r from-brand-950/40 via-surface/80 to-slate-900/90 flex items-start justify-between relative overflow-hidden">
          <div className="flex items-center gap-3.5 relative z-10">
            <div className={`w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 shadow-lg ${
              isCompleted
                ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 shadow-glow-emerald'
                : isError
                ? 'bg-rose-500/20 text-rose-400 border border-rose-500/40'
                : isApplyingUpdate
                ? 'bg-brand-600/30 text-brand-300 border border-brand-500/40 animate-pulse'
                : 'bg-gradient-to-tr from-brand-600 to-indigo-600 text-white shadow-glow-brand'
            }`}>
              {isCompleted ? (
                <CheckCircle2 size={26} />
              ) : isError ? (
                <AlertTriangle size={26} />
              ) : isApplyingUpdate ? (
                <RefreshCw size={24} className="animate-spin" />
              ) : (
                <Sparkles size={24} className="text-amber-300" />
              )}
            </div>

            <div>
              <div className="flex items-center gap-2">
                <h2 id="update-dialog-title" className="text-base sm:text-lg font-extrabold tracking-wide text-slate-100">
                  {isCompleted
                    ? t.completedTitle
                    : isApplyingUpdate
                    ? t.updatingTitle
                    : t.modalTitle}
                </h2>
                <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded-full bg-brand-500/20 text-brand-400 border border-brand-500/30">
                  {latestVersion}
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                {isCompleted
                  ? t.completedDesc
                  : isApplyingUpdate
                  ? statusMsg
                  : t.modalSubtitle}
              </p>
            </div>
          </div>

          {!isApplyingUpdate && (
            <button
              type="button"
              onClick={remindUpdateLater}
              className="text-slate-400 hover:text-slate-100 p-1.5 rounded-xl hover:bg-surface-hover transition-colors cursor-pointer"
              aria-label={t.close}
            >
              <X size={18} />
            </button>
          )}
        </div>

        {/* Modal Body */}
        <div className="p-5 sm:p-6 space-y-4 overflow-y-auto max-h-[50vh] touch-scroll">
          {/* Version Comparison Bar */}
          <div className="flex items-center justify-between p-3.5 rounded-2xl bg-slate-900/80 border border-border/80">
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-400 font-medium">{t.currentVersion}:</span>
              <span className="text-xs font-mono font-bold px-2 py-0.5 rounded-lg bg-surface text-slate-300 border border-border">
                {currentVersion}
              </span>
            </div>

            <ArrowRight size={14} className="text-brand-400 shrink-0 mx-2" />

            <div className="flex items-center gap-2">
              <span className="text-xs text-brand-300 font-semibold">{t.latestVersion}:</span>
              <span className="text-xs font-mono font-extrabold px-2.5 py-0.5 rounded-lg bg-brand-600/30 text-brand-300 border border-brand-500/40 shadow-glow-brand">
                {latestVersion}
              </span>
            </div>
          </div>

          {/* If actively updating */}
          {(isApplyingUpdate || isError) ? (
            <div className="space-y-4 py-2">
              {/* Progress Bar */}
              <div className="space-y-1.5">
                <div className="flex justify-between items-center text-xs">
                  <span className="font-semibold text-slate-300 flex items-center gap-1.5">
                    <RefreshCw size={12} className={isCompleted ? '' : 'animate-spin text-brand-400'} />
                    {statusMsg}
                  </span>
                  <span className="font-mono font-bold text-brand-400">{progress}%</span>
                </div>
                <div className="w-full h-2.5 bg-slate-900 rounded-full overflow-hidden p-0.5 border border-border">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${
                      isCompleted
                        ? 'bg-gradient-to-r from-emerald-500 to-teal-400'
                        : isError
                        ? 'bg-rose-500'
                        : 'bg-gradient-to-r from-brand-600 via-indigo-500 to-fuchsia-500 animate-pulse'
                    }`}
                    style={{ width: `${progress}%` }}
                  />
                </div>
              </div>

              {/* Step Checklist */}
              <div className="space-y-2 rounded-2xl bg-surface/40 border border-border/60 p-3.5 text-xs text-slate-300">
                {checklistSteps.map((step) => {
                  const active = progress >= step.threshold;
                  return (
                    <div key={step.label} className="flex items-center gap-2">
                      <span className={`w-2 h-2 rounded-full ${active ? 'bg-emerald-400' : 'bg-slate-600'}`} />
                      <span className={active ? 'text-slate-200' : 'text-slate-500'}>
                        {step.label}
                      </span>
                    </div>
                  );
                })}
              </div>

              {/* Live Terminal Log Toggle */}
              <div>
                <button
                  type="button"
                  onClick={() => setShowLogs(!showLogs)}
                  className="flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-200 font-mono transition-colors cursor-pointer"
                >
                  <Terminal size={13} />
                  <span>{showLogs ? t.hideLogs : t.showLogs}</span>
                  {showLogs ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                </button>

                {showLogs && (
                  <div
                    ref={logScrollRef}
                    className="mt-2 p-3 bg-black/90 border border-slate-800 rounded-xl font-mono text-[11px] text-emerald-400 max-h-36 overflow-y-auto space-y-1 shadow-inner select-text"
                  >
                    {updateStatus?.logs && updateStatus.logs.length > 0 ? (
                      updateStatus.logs.map((log, i) => (
                        <div key={i} className="leading-tight break-all">
                          {log}
                        </div>
                      ))
                    ) : (
                      <div className="text-slate-500">{isEn ? 'Listening to updater logs...' : 'Aguardando logs da atualização...'}</div>
                    )}
                  </div>
                )}
              </div>

              {/* Countdown Alert on completion */}
              {isCompleted && countdown !== null && (
                <div className="p-3 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs flex items-center justify-between">
                  <span className="font-semibold">{t.completedDesc}</span>
                  <span className="font-mono font-bold bg-emerald-500/20 px-2 py-0.5 rounded-lg">
                    {t.reloadingIn.replace('{seconds}', String(countdown))}
                  </span>
                </div>
              )}

              {/* Error Alert */}
              {isError && (
                <div className="p-3 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs space-y-1">
                  <div className="font-bold flex items-center gap-1.5">
                    <AlertTriangle size={14} />
                    {t.errorTitle}
                  </div>
                  <p className="text-slate-300">{updateStatus?.error === 'update_invalid_download'
                    ? (isEn ? 'The downloaded update is incomplete or invalid. Please try again.' : 'A atualização baixada está incompleta ou é inválida. Tente novamente.')
                    : (updateStatus?.error || statusMsg)}</p>
                </div>
              )}
            </div>
          ) : (
            /* Idle / Prompt view */
            <div className="space-y-3.5">
              {isAndroid && (updateInfo?.android_version_skew === 'minor_ahead' || updateInfo?.android_version_skew === 'major_ahead') && (
                <div
                  role="alert"
                  data-testid="android-version-skew-warning"
                  className="p-3.5 rounded-2xl border border-amber-500/35 bg-amber-500/[0.10] text-amber-200 text-xs leading-relaxed flex items-start gap-2.5"
                >
                  <AlertTriangle size={16} className="text-amber-400 shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <div className="font-bold text-amber-300">
                      {updateInfo.android_version_skew === 'major_ahead'
                        ? androidT.versionSkewMajorTitle
                        : androidT.versionSkewMinorTitle}
                    </div>
                    <p className="text-[11px] text-amber-100/85">
                      {(updateInfo.android_version_skew === 'major_ahead'
                        ? androidT.versionSkewMajorDesc
                        : androidT.versionSkewMinorDesc
                      )?.replace('{serverVersion}', updateInfo.android_server_version || '?')}
                    </p>
                  </div>
                </div>
              )}
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span className="font-semibold text-slate-300">{releaseName}</span>
                {publishedDate && <span>{t.publishedAt}: {publishedDate}</span>}
              </div>

              {/* Release Notes container */}
              <div className="rounded-2xl bg-surface/50 border border-border p-4 max-h-72 overflow-y-auto space-y-1 touch-scroll select-text">
                <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-2 flex items-center gap-1">
                  <ShieldCheck size={13} className="text-brand-400" />
                  {t.releaseNotes}
                </div>
                {renderFormattedNotes(releaseNotes)}
              </div>

              {/* GitHub Link */}
              {updateInfo?.html_url && (
                <div className="flex justify-end">
                  <a
                    href={updateInfo.html_url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 text-xs text-brand-400 hover:text-brand-300 transition-colors"
                  >
                    <span>{t.viewOnGithub}</span>
                    <ExternalLink size={12} />
                  </a>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Modal Footer Controls */}
        <div className="p-4 sm:p-5 border-t border-border/60 bg-surface/80 flex flex-col sm:flex-row items-center justify-between gap-3">
          {!isApplyingUpdate ? (
            <>
              {/* Dismiss / Ignore button */}
              <button
                type="button"
                onClick={() => dismissUpdate(latestVersion)}
                className="w-full sm:w-auto text-xs text-slate-400 hover:text-slate-200 flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl hover:bg-surface-elevated transition-colors cursor-pointer"
                title={isEn ? 'Never ask again for this version' : 'Não perguntar novamente para esta versão'}
              >
                <EyeOff size={14} />
                <span>{t.ignoreVersion}</span>
              </button>

              <div className="w-full sm:w-auto flex items-center justify-end gap-2.5">
                {/* Remind later */}
                <button
                  type="button"
                  onClick={remindUpdateLater}
                  className="flex-1 sm:flex-none text-xs font-semibold text-slate-300 hover:text-white py-2.5 px-4 rounded-xl border border-border hover:bg-surface-elevated transition-colors cursor-pointer flex items-center justify-center gap-1.5"
                >
                  <Clock size={14} />
                  <span>{t.remindLater}</span>
                </button>

                {/* Primary Update Button */}
                <button
                  type="button"
                  autoFocus
                  onClick={applyAppUpdate}
                  className="flex-1 sm:flex-none text-xs font-extrabold text-white py-2.5 px-5 rounded-xl bg-gradient-to-r from-brand-600 to-indigo-600 hover:from-brand-500 hover:to-indigo-500 shadow-lg shadow-brand-600/30 hover:shadow-brand-600/50 transition-all cursor-pointer flex items-center justify-center gap-2"
                >
                  <Download size={15} />
                  <span>{t.updateNow}</span>
                </button>
              </div>
            </>
          ) : isError ? (
            /* Error controls */
            <div className="w-full flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setUpdateModalOpen(false)}
                className="text-xs font-semibold text-slate-300 py-2.5 px-4 rounded-xl border border-border hover:bg-surface-elevated transition-colors cursor-pointer"
              >
                {t.close}
              </button>
              <button
                type="button"
                onClick={applyAppUpdate}
                className="text-xs font-bold text-white py-2.5 px-4 rounded-xl bg-brand-600 hover:bg-brand-500 transition-colors cursor-pointer flex items-center gap-1.5"
              >
                <RefreshCw size={14} />
                <span>{t.retry}</span>
              </button>
            </div>
          ) : (
            /* In progress message */
            <div className="w-full flex items-center justify-center text-xs text-slate-400 py-1">
              <span className="italic">
                {isEn ? 'Please keep the application open during update...' : 'Por favor, mantenha o aplicativo aberto durante a atualização...'}
              </span>
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
};
