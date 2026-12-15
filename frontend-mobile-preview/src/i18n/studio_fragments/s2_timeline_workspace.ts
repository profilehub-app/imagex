/**
 * Bilingual i18n fragment (`pt-BR` / `en-US`) for IMAGEX Studio Sprint 2 (Workstream 1):
 * - Multi-Track Timeline (`TimelinePanel`)
 * - Adaptive Workspace Shell (`StudioWorkspace`: Desktop Full-Power + Mobile PWA)
 * - Offline Persistence, Quota Guard (`RT-17`), Demo Project (`B-19`), Adjustment Layers (`B-18`)
 *
 * Conventions:
 * - 100% key parity between `S2_STUDIO_TRANSLATIONS_PT_BR` and `S2_STUDIO_TRANSLATIONS_EN_US`.
 * - 100% single-brace `{var}` interpolation (never double-brace syntax).
 */

export type S2StudioLanguage = 'pt-BR' | 'en-US';

export const S2_STUDIO_TRANSLATIONS_PT_BR = {
  // === Workspace Header & Project ===
  'studio.s2.workspace.title': 'IMAGEX Studio',
  'studio.s2.workspace.untitledProject': 'Projeto sem título',
  'studio.s2.workspace.demoBadge': 'Demo',
  'studio.s2.workspace.save': 'Salvar',
  'studio.s2.workspace.saving': 'Salvando...',
  'studio.s2.workspace.savedLocal': 'Salvo localmente ({time})',
  'studio.s2.workspace.savedServer': 'Sincronizado ({time})',
  'studio.s2.workspace.offlineMode': 'Modo offline local',
  'studio.s2.workspace.codecsButton': 'Codecs',
  'studio.s2.workspace.performanceButton': 'Desempenho',
  'studio.s2.workspace.exportButton': 'Exportar MP4',
  'studio.s2.workspace.onboardingButton': 'Projeto Demo',
  'studio.s2.workspace.back': 'Voltar',
  'studio.s2.workspace.desktopMode': 'Desktop Full-Power',
  'studio.s2.workspace.mobileMode': 'Mobile PWA',

  // === Banners: Offline Media, Crash Recovery, Storage Quota ===
  'studio.s2.banner.offlineMediaTitle': 'Mídia offline detectada ({count} clipe(s))',
  'studio.s2.banner.offlineMediaBody': 'Alguns arquivos originais não foram encontrados no servidor ou cache local. Reconecte a mídia antes de exportar.',
  'studio.s2.banner.offlineMediaAction': 'Selecionar clipes offline',
  'studio.s2.banner.crashRecoveryTitle': 'Recuperação automática disponível',
  'studio.s2.banner.crashRecoveryBody': 'Encontramos um snapshot local salvo em {time}. Deseja restaurar?',
  'studio.s2.banner.crashRecoveryRestore': 'Restaurar',
  'studio.s2.banner.crashRecoveryDismiss': 'Descartar',
  'studio.s2.banner.quotaWarning': 'Armazenamento local em {percent}% ({usedMb} MB de {quotaMb} MB). Snapshots antigos serão limpos automaticamente.',
  'studio.s2.banner.quotaCritical': 'Espaço local crítico ({percent}%). Limpe projetos antigos para evitar perda de autosave.',
  'studio.s2.banner.memoryFallback': 'IndexedDB indisponível neste navegador — usando cache temporário em memória.',

  // === Panels & Mobile Bottom Drawer ===
  'studio.s2.panel.mediaBin': 'Mídia',
  'studio.s2.panel.viewport': 'Visualizador',
  'studio.s2.panel.inspector': 'Inspetor',
  'studio.s2.panel.mixer': 'Mixer de Áudio',
  'studio.s2.panel.timeline': 'Timeline',
  'studio.s2.panel.more': 'Mais',
  'studio.s2.mobile.expandDrawer': 'Expandir painel',
  'studio.s2.mobile.collapseDrawer': 'Recolher painel',

  // === Viewport Fallback ===
  'studio.s2.viewport.fallbackTitle': 'Preview da Timeline',
  'studio.s2.viewport.fallbackSubtitle': 'Conecte o motor WebGL2 ou reproduza com J / K / L e Espaço.',
  'studio.s2.viewport.activeClips': '{count} camada(s) ativa(s) no frame atual',
  'studio.s2.viewport.noActiveClip': 'Nenhum clipe sob o cursor',
  'studio.s2.viewport.resolution': '{width}x{height} · {fps} fps',
  'studio.s2.viewport.play': 'Reproduzir',
  'studio.s2.viewport.pause': 'Pausar',
  'studio.s2.viewport.stepBack': 'Voltar 1s',
  'studio.s2.viewport.stepForward': 'Avançar 1s',
  'studio.s2.viewport.goStart': 'Ir para o início',

  // === Inspector & Paste Attributes ===
  'studio.s2.inspector.noSelection': 'Selecione um clipe na timeline para editar propriedades.',
  'studio.s2.inspector.clipName': 'Nome do clipe',
  'studio.s2.inspector.clipKind': 'Tipo',
  'studio.s2.inspector.kind.media': 'Mídia',
  'studio.s2.inspector.kind.compound': 'Sequência Aninhada',
  'studio.s2.inspector.kind.adjustment': 'Camada de Ajuste',
  'studio.s2.inspector.kind.text': 'Texto',
  'studio.s2.inspector.transform': 'Transformação',
  'studio.s2.inspector.posX': 'Posição X',
  'studio.s2.inspector.posY': 'Posição Y',
  'studio.s2.inspector.scale': 'Escala (%)',
  'studio.s2.inspector.rotation': 'Rotação (°)',
  'studio.s2.inspector.opacity': 'Opacidade (%)',
  'studio.s2.inspector.audioSpeed': 'Áudio e Velocidade',
  'studio.s2.inspector.volume': 'Volume (%)',
  'studio.s2.inspector.speed': 'Velocidade (x)',
  'studio.s2.inspector.adjustment': 'Ajustes de Cor (Camada de Ajuste)',
  'studio.s2.inspector.brightness': 'Brilho',
  'studio.s2.inspector.contrast': 'Contraste',
  'studio.s2.inspector.saturation': 'Saturação',
  'studio.s2.inspector.copyAttributes': 'Copiar Atributos',
  'studio.s2.inspector.pasteAttributes': 'Colar Atributos',
  'studio.s2.inspector.attributesCopied': 'Atributos copiados de "{name}"',
  'studio.s2.inspector.pasteApply': 'Aplicar nos clipes selecionados',
  'studio.s2.inspector.enterNested': 'Abrir Sequência Aninhada',
  'studio.s2.inspector.toggleOffline': 'Simular mídia offline',

  // === Timeline Toolbar & Tools ===
  'studio.s2.timeline.tool.select': 'Selecionar (V)',
  'studio.s2.timeline.tool.razor': 'Navalha / Cortar (C)',
  'studio.s2.timeline.tool.ripple': 'Exclusão Ripple',
  'studio.s2.timeline.tool.roll': 'Edição Roll',
  'studio.s2.timeline.tool.slip': 'Edição Slip',
  'studio.s2.timeline.tool.slide': 'Edição Slide (U)',
  'studio.s2.timeline.tool.rateStretch': 'Esticar Velocidade (R)',
  'studio.s2.timeline.snapOn': 'Imã Magnético: Ligado (N)',
  'studio.s2.timeline.snapOff': 'Imã Magnético: Desligado (N)',
  'studio.s2.timeline.addMarker': 'Adicionar Marcador (M)',
  'studio.s2.timeline.setIn': 'Definir In (I)',
  'studio.s2.timeline.setOut': 'Definir Out (O)',
  'studio.s2.timeline.clearInOut': 'Limpar In/Out',
  'studio.s2.timeline.addAdjustment': 'Camada de Ajuste',
  'studio.s2.timeline.undo': 'Desfazer (Ctrl+Z)',
  'studio.s2.timeline.redo': 'Refazer (Ctrl+Shift+Z)',
  'studio.s2.timeline.shuttle': 'Shuttle {rate}x (J/K/L)',
  'studio.s2.timeline.zoomIn': 'Aumentar zoom',
  'studio.s2.timeline.zoomOut': 'Diminuir zoom',
  'studio.s2.timeline.zoomLabel': '{px} px/s',
  'studio.s2.timeline.inOutRange': 'In {inTime} → Out {outTime}',
  'studio.s2.timeline.noInOut': 'Sem faixa In/Out',

  // === Dual-Frame HUD (Roll / Slip) ===
  'studio.s2.timeline.dualFrame.rollTitle': 'Dual-Frame · Edição Roll',
  'studio.s2.timeline.dualFrame.slipTitle': 'Dual-Frame · Edição Slip',
  'studio.s2.timeline.dualFrame.frameA': 'Frame A (Saída)',
  'studio.s2.timeline.dualFrame.frameB': 'Frame B (Entrada)',
  'studio.s2.timeline.dualFrame.delta': 'Delta: {ms} ms',
  'studio.s2.timeline.dualFrame.nudgeLeft': '-0,25s',
  'studio.s2.timeline.dualFrame.nudgeRight': '+0,25s',

  // === Sequences (Multi-Timeline / Nested F17b) ===
  'studio.s2.sequence.main': 'Principal',
  'studio.s2.sequence.nestedPrefix': 'Aninhada:',
  'studio.s2.sequence.add': 'Nova Sequência',
  'studio.s2.sequence.backToMain': 'Voltar para Principal',
  'studio.s2.sequence.cycleError': 'Ciclo detectado entre sequências aninhadas ({source} → {target}).',

  // === Track Headers ===
  'studio.s2.track.mute': 'Silenciar faixa',
  'studio.s2.track.solo': 'Solo na faixa',
  'studio.s2.track.lock': 'Travar faixa',
  'studio.s2.track.hide': 'Ocultar faixa',
  'studio.s2.track.syncLock': 'Auto-Sync Lock',
  'studio.s2.track.rename': 'Renomear faixa',
  'studio.s2.track.height': 'Altura da faixa ({size})',
  'studio.s2.track.addVideo': '+ Vídeo',
  'studio.s2.track.addAudio': '+ Áudio',
  'studio.s2.track.addText': '+ Texto',
  'studio.s2.track.addAdjustment': '+ Ajuste',
  'studio.s2.track.delete': 'Remover faixa',
  'studio.s2.clip.offlineBadge': 'OFFLINE',
  'studio.s2.clip.nestedBadge': 'COMPOUND',
  'studio.s2.clip.adjustmentBadge': 'AJUSTE',
  'studio.s2.clip.speedBadge': '{speed}x',

  // === Export MP4 Modal ===
  'studio.s2.export.title': 'Exportar Projeto (MP4)',
  'studio.s2.export.subtitle': 'Renderização no servidor via motor FFmpeg do IMAGEX Studio',
  'studio.s2.export.resolution': 'Resolução',
  'studio.s2.export.fps': 'Taxa de quadros',
  'studio.s2.export.codec': 'Codec de vídeo',
  'studio.s2.export.rangeAll': 'Timeline completa',
  'studio.s2.export.rangeInOut': 'Apenas faixa In/Out',
  'studio.s2.export.start': 'Iniciar Exportação',
  'studio.s2.export.exporting': 'Enviando job de renderização...',
  'studio.s2.export.queued': 'Job de exportação criado (ID: {jobId}).',
  'studio.s2.export.failed': 'Falha ao iniciar exportação: {error}',
  'studio.s2.export.close': 'Fechar',

  // === Performance Settings Fallback Modal ===
  'studio.s2.perf.title': 'Configurações de Desempenho',
  'studio.s2.perf.subtitle': 'Ajuste a qualidade do preview, proxies e uso de recursos para este dispositivo.',
  'studio.s2.perf.profile': 'Perfil de Desempenho',
  'studio.s2.perf.profile.ultra': 'Ultra',
  'studio.s2.perf.profile.high': 'Alto',
  'studio.s2.perf.profile.balanced': 'Equilibrado',
  'studio.s2.perf.profile.performance': 'Desempenho',
  'studio.s2.perf.profile.custom': 'Personalizado',
  'studio.s2.perf.autoProxy': 'Proxy automático para arquivos pesados',
  'studio.s2.perf.hwAccel': 'Aceleração por hardware (GPU)',
  'studio.s2.perf.webglEffects': 'Efeitos WebGL2 em tempo real no preview',
  'studio.s2.perf.mobileLowPower': 'Modo econômico para iOS/Android PWA',
  'studio.s2.perf.ramBudget': 'Cache RAM ({mb} MB)',
  'studio.s2.perf.threads': 'Threads de worker ({count})',
  'studio.s2.perf.save': 'Aplicar e Salvar',

  // === Onboarding / Demo Project Modal (B-19) ===
  'studio.s2.onboarding.title': 'Bem-vindo ao IMAGEX Studio',
  'studio.s2.onboarding.subtitle': 'Carregue um projeto demonstrativo completo com múltiplas trilhas, camada de ajuste, marcadores e sequência aninhada.',
  'studio.s2.onboarding.loadDemo': 'Carregar Projeto Demo',
  'studio.s2.onboarding.newEmpty': 'Criar Projeto Vazio',
  'studio.s2.onboarding.shortcutsTitle': 'Atalhos Essenciais',
  'studio.s2.onboarding.shortcutsList': 'V Selecionar · C Navalha · U Slide · R Velocidade · N Imã · I/O Faixa · M Marcador · J/K/L Shuttle · Ctrl+Z Desfazer',
} as const;

export const S2_STUDIO_TRANSLATIONS_EN_US: Record<
  keyof typeof S2_STUDIO_TRANSLATIONS_PT_BR,
  string
> = {
  // === Workspace Header & Project ===
  'studio.s2.workspace.title': 'IMAGEX Studio',
  'studio.s2.workspace.untitledProject': 'Untitled Project',
  'studio.s2.workspace.demoBadge': 'Demo',
  'studio.s2.workspace.save': 'Save',
  'studio.s2.workspace.saving': 'Saving...',
  'studio.s2.workspace.savedLocal': 'Saved locally ({time})',
  'studio.s2.workspace.savedServer': 'Synced ({time})',
  'studio.s2.workspace.offlineMode': 'Local offline mode',
  'studio.s2.workspace.codecsButton': 'Codecs',
  'studio.s2.workspace.performanceButton': 'Performance',
  'studio.s2.workspace.exportButton': 'Export MP4',
  'studio.s2.workspace.onboardingButton': 'Demo Project',
  'studio.s2.workspace.back': 'Back',
  'studio.s2.workspace.desktopMode': 'Desktop Full-Power',
  'studio.s2.workspace.mobileMode': 'Mobile PWA',

  // === Banners: Offline Media, Crash Recovery, Storage Quota ===
  'studio.s2.banner.offlineMediaTitle': 'Offline media detected ({count} clip(s))',
  'studio.s2.banner.offlineMediaBody': 'Some source files were not found on the server or local cache. Relink media before exporting.',
  'studio.s2.banner.offlineMediaAction': 'Select offline clips',
  'studio.s2.banner.crashRecoveryTitle': 'Auto-recovery snapshot available',
  'studio.s2.banner.crashRecoveryBody': 'Found a local snapshot saved at {time}. Would you like to restore it?',
  'studio.s2.banner.crashRecoveryRestore': 'Restore',
  'studio.s2.banner.crashRecoveryDismiss': 'Dismiss',
  'studio.s2.banner.quotaWarning': 'Local storage at {percent}% ({usedMb} MB of {quotaMb} MB). Older snapshots will be pruned automatically.',
  'studio.s2.banner.quotaCritical': 'Critical local storage ({percent}%). Clear old projects to prevent autosave loss.',
  'studio.s2.banner.memoryFallback': 'IndexedDB unavailable in this browser — using temporary in-memory cache.',

  // === Panels & Mobile Bottom Drawer ===
  'studio.s2.panel.mediaBin': 'Media',
  'studio.s2.panel.viewport': 'Viewport',
  'studio.s2.panel.inspector': 'Inspector',
  'studio.s2.panel.mixer': 'Audio Mixer',
  'studio.s2.panel.timeline': 'Timeline',
  'studio.s2.panel.more': 'More',
  'studio.s2.mobile.expandDrawer': 'Expand drawer',
  'studio.s2.mobile.collapseDrawer': 'Collapse drawer',

  // === Viewport Fallback ===
  'studio.s2.viewport.fallbackTitle': 'Timeline Preview',
  'studio.s2.viewport.fallbackSubtitle': 'Connect the WebGL2 engine or play with J / K / L and Space.',
  'studio.s2.viewport.activeClips': '{count} active layer(s) at current frame',
  'studio.s2.viewport.noActiveClip': 'No clip under playhead',
  'studio.s2.viewport.resolution': '{width}x{height} · {fps} fps',
  'studio.s2.viewport.play': 'Play',
  'studio.s2.viewport.pause': 'Pause',
  'studio.s2.viewport.stepBack': 'Back 1s',
  'studio.s2.viewport.stepForward': 'Forward 1s',
  'studio.s2.viewport.goStart': 'Go to start',

  // === Inspector & Paste Attributes ===
  'studio.s2.inspector.noSelection': 'Select a clip on the timeline to edit its properties.',
  'studio.s2.inspector.clipName': 'Clip name',
  'studio.s2.inspector.clipKind': 'Type',
  'studio.s2.inspector.kind.media': 'Media',
  'studio.s2.inspector.kind.compound': 'Nested Sequence',
  'studio.s2.inspector.kind.adjustment': 'Adjustment Layer',
  'studio.s2.inspector.kind.text': 'Text',
  'studio.s2.inspector.transform': 'Transform',
  'studio.s2.inspector.posX': 'Position X',
  'studio.s2.inspector.posY': 'Position Y',
  'studio.s2.inspector.scale': 'Scale (%)',
  'studio.s2.inspector.rotation': 'Rotation (°)',
  'studio.s2.inspector.opacity': 'Opacity (%)',
  'studio.s2.inspector.audioSpeed': 'Audio & Speed',
  'studio.s2.inspector.volume': 'Volume (%)',
  'studio.s2.inspector.speed': 'Speed (x)',
  'studio.s2.inspector.adjustment': 'Color Adjustments (Adjustment Layer)',
  'studio.s2.inspector.brightness': 'Brightness',
  'studio.s2.inspector.contrast': 'Contrast',
  'studio.s2.inspector.saturation': 'Saturation',
  'studio.s2.inspector.copyAttributes': 'Copy Attributes',
  'studio.s2.inspector.pasteAttributes': 'Paste Attributes',
  'studio.s2.inspector.attributesCopied': 'Attributes copied from "{name}"',
  'studio.s2.inspector.pasteApply': 'Apply to selected clips',
  'studio.s2.inspector.enterNested': 'Open Nested Sequence',
  'studio.s2.inspector.toggleOffline': 'Simulate offline media',

  // === Timeline Toolbar & Tools ===
  'studio.s2.timeline.tool.select': 'Select (V)',
  'studio.s2.timeline.tool.razor': 'Razor / Split (C)',
  'studio.s2.timeline.tool.ripple': 'Ripple Delete',
  'studio.s2.timeline.tool.roll': 'Roll Edit',
  'studio.s2.timeline.tool.slip': 'Slip Edit',
  'studio.s2.timeline.tool.slide': 'Slide Edit (U)',
  'studio.s2.timeline.tool.rateStretch': 'Rate Stretch (R)',
  'studio.s2.timeline.snapOn': 'Magnetic Snap: On (N)',
  'studio.s2.timeline.snapOff': 'Magnetic Snap: Off (N)',
  'studio.s2.timeline.addMarker': 'Add Marker (M)',
  'studio.s2.timeline.setIn': 'Set In (I)',
  'studio.s2.timeline.setOut': 'Set Out (O)',
  'studio.s2.timeline.clearInOut': 'Clear In/Out',
  'studio.s2.timeline.addAdjustment': 'Adjustment Layer',
  'studio.s2.timeline.undo': 'Undo (Ctrl+Z)',
  'studio.s2.timeline.redo': 'Redo (Ctrl+Shift+Z)',
  'studio.s2.timeline.shuttle': 'Shuttle {rate}x (J/K/L)',
  'studio.s2.timeline.zoomIn': 'Zoom in',
  'studio.s2.timeline.zoomOut': 'Zoom out',
  'studio.s2.timeline.zoomLabel': '{px} px/s',
  'studio.s2.timeline.inOutRange': 'In {inTime} → Out {outTime}',
  'studio.s2.timeline.noInOut': 'No In/Out range',

  // === Dual-Frame HUD (Roll / Slip) ===
  'studio.s2.timeline.dualFrame.rollTitle': 'Dual-Frame · Roll Edit',
  'studio.s2.timeline.dualFrame.slipTitle': 'Dual-Frame · Slip Edit',
  'studio.s2.timeline.dualFrame.frameA': 'Frame A (Out)',
  'studio.s2.timeline.dualFrame.frameB': 'Frame B (In)',
  'studio.s2.timeline.dualFrame.delta': 'Delta: {ms} ms',
  'studio.s2.timeline.dualFrame.nudgeLeft': '-0.25s',
  'studio.s2.timeline.dualFrame.nudgeRight': '+0.25s',

  // === Sequences (Multi-Timeline / Nested F17b) ===
  'studio.s2.sequence.main': 'Main',
  'studio.s2.sequence.nestedPrefix': 'Nested:',
  'studio.s2.sequence.add': 'New Sequence',
  'studio.s2.sequence.backToMain': 'Back to Main',
  'studio.s2.sequence.cycleError': 'Cycle detected between nested sequences ({source} → {target}).',

  // === Track Headers ===
  'studio.s2.track.mute': 'Mute track',
  'studio.s2.track.solo': 'Solo track',
  'studio.s2.track.lock': 'Lock track',
  'studio.s2.track.hide': 'Hide track',
  'studio.s2.track.syncLock': 'Auto-Sync Lock',
  'studio.s2.track.rename': 'Rename track',
  'studio.s2.track.height': 'Track height ({size})',
  'studio.s2.track.addVideo': '+ Video',
  'studio.s2.track.addAudio': '+ Audio',
  'studio.s2.track.addText': '+ Text',
  'studio.s2.track.addAdjustment': '+ Adjust',
  'studio.s2.track.delete': 'Remove track',
  'studio.s2.clip.offlineBadge': 'OFFLINE',
  'studio.s2.clip.nestedBadge': 'COMPOUND',
  'studio.s2.clip.adjustmentBadge': 'ADJUST',
  'studio.s2.clip.speedBadge': '{speed}x',

  // === Export MP4 Modal ===
  'studio.s2.export.title': 'Export Project (MP4)',
  'studio.s2.export.subtitle': 'Server-side rendering via IMAGEX Studio FFmpeg engine',
  'studio.s2.export.resolution': 'Resolution',
  'studio.s2.export.fps': 'Frame rate',
  'studio.s2.export.codec': 'Video codec',
  'studio.s2.export.rangeAll': 'Full timeline',
  'studio.s2.export.rangeInOut': 'In/Out range only',
  'studio.s2.export.start': 'Start Export',
  'studio.s2.export.exporting': 'Submitting render job...',
  'studio.s2.export.queued': 'Export job queued (ID: {jobId}).',
  'studio.s2.export.failed': 'Failed to start export: {error}',
  'studio.s2.export.close': 'Close',

  // === Performance Settings Fallback Modal ===
  'studio.s2.perf.title': 'Performance Settings',
  'studio.s2.perf.subtitle': 'Tune preview quality, proxies, and resource budgets for this device.',
  'studio.s2.perf.profile': 'Performance Profile',
  'studio.s2.perf.profile.ultra': 'Ultra',
  'studio.s2.perf.profile.high': 'High',
  'studio.s2.perf.profile.balanced': 'Balanced',
  'studio.s2.perf.profile.performance': 'Performance',
  'studio.s2.perf.profile.custom': 'Custom',
  'studio.s2.perf.autoProxy': 'Automatic proxy for heavy media',
  'studio.s2.perf.hwAccel': 'Hardware acceleration (GPU)',
  'studio.s2.perf.webglEffects': 'Real-time WebGL2 preview effects',
  'studio.s2.perf.mobileLowPower': 'Low-power mode for iOS/Android PWA',
  'studio.s2.perf.ramBudget': 'RAM cache ({mb} MB)',
  'studio.s2.perf.threads': 'Worker threads ({count})',
  'studio.s2.perf.save': 'Apply & Save',

  // === Onboarding / Demo Project Modal (B-19) ===
  'studio.s2.onboarding.title': 'Welcome to IMAGEX Studio',
  'studio.s2.onboarding.subtitle': 'Load a complete demo project featuring multi-track editing, an adjustment layer, markers, and a nested sequence.',
  'studio.s2.onboarding.loadDemo': 'Load Demo Project',
  'studio.s2.onboarding.newEmpty': 'Create Empty Project',
  'studio.s2.onboarding.shortcutsTitle': 'Essential Shortcuts',
  'studio.s2.onboarding.shortcutsList': 'V Select · C Razor · U Slide · R Rate Stretch · N Snap · I/O Range · M Marker · J/K/L Shuttle · Ctrl+Z Undo',
};

export type S2StudioTranslationKey = keyof typeof S2_STUDIO_TRANSLATIONS_PT_BR;

export const S2_STUDIO_TRANSLATIONS: Record<
  S2StudioLanguage,
  Record<S2StudioTranslationKey, string>
> = {
  'pt-BR': S2_STUDIO_TRANSLATIONS_PT_BR,
  'en-US': S2_STUDIO_TRANSLATIONS_EN_US,
};

export function tStudioS2(
  lang: S2StudioLanguage,
  key: S2StudioTranslationKey,
  params?: Record<string, string | number>,
): string {
  const dict = S2_STUDIO_TRANSLATIONS[lang] ?? S2_STUDIO_TRANSLATIONS['pt-BR'];
  let template = dict[key] ?? S2_STUDIO_TRANSLATIONS['en-US'][key] ?? String(key);
  if (params) {
    for (const [paramKey, value] of Object.entries(params)) {
      template = template.replace(
        new RegExp(`\\{${paramKey}\\}`, 'g'),
        String(value),
      );
    }
  }
  return template;
}
