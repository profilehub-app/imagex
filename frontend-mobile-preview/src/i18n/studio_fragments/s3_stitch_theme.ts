/**
 * IMAGEX Studio — Google Stitch Theme & Appearance Translations (PT-BR / EN-US)
 */

export const S3_STITCH_THEME_PT_BR = {
  'studio.theme.light': 'Daylight Claro',
  'studio.theme.dark': 'Estúdio Escuro',
  'studio.theme.lightShort': 'Daylight',
  'studio.theme.darkShort': 'Escuro',
  'studio.theme.toggle': 'Alternar tema Claro/Escuro',
  'studio.theme.appearance': 'Aparência do Estúdio',

  // Header & Save feedback
  'studio.header.saved': 'Salvo',
  'studio.header.unsaved': 'Alterações não salvas',
  'studio.header.undoTooltip': 'Desfazer (Ctrl+Z)',
  'studio.header.redoTooltip': 'Refazer (Ctrl+Shift+Z)',
  'studio.header.exportBtn': 'Exportar',
  'studio.header.settingsBtn': 'Ajustes',
  'studio.header.newProjectTitle': 'Novo Projeto',

  // Stitch Left Category Rail
  'studio.rail.media': 'Mídia',
  'studio.rail.audio': 'Áudio',
  'studio.rail.text': 'Texto',
  'studio.rail.cuts': 'Cortes',
  'studio.rail.filters': 'Filtros',
  'studio.rail.effects': 'Efeitos',

  // Compact Media Bin (Stitch left rail)
  'studio.mediabin.compactTitle': 'Mídia do Projeto',
  'studio.mediabin.importBtn': 'Importar',
  'studio.mediabin.galleryBtn': 'Galeria',
  'studio.mediabin.searchPlaceholder': 'Buscar arquivos...',
  'studio.mediabin.dropHint': 'Importe vídeos, fotos ou áudios para começar',
  'studio.mediabin.addToTimeline': 'Adicionar à timeline',
  'studio.mediabin.inTimeline': 'Na timeline',
  'studio.mediabin.filtersToggle': 'Pastas e Proxies',

  // Stage & Transport
  'studio.stage.emptyTitle': 'Nenhum vídeo na agulha',
  'studio.stage.emptySubtitle': 'Importe um vídeo ou foto à esquerda e clique em + para visualizar aqui',
  'studio.stage.originalBtn': 'Original',
  'studio.stage.fullscreenBtn': 'Tela cheia',

  // Inspector (Stitch 3-tab right panel)
  'studio.inspector.selectedClip': 'Clipe Selecionado',
  'studio.inspector.tabVideo': 'Vídeo',
  'studio.inspector.tabColor': 'Cor',
  'studio.inspector.tabAudio': 'Áudio',
  'studio.inspector.framingTitle': 'Enquadramento & Ritmo',
  'studio.inspector.scale': 'Escala',
  'studio.inspector.speed': 'Velocidade',
  'studio.inspector.opacity': 'Opacidade',
  'studio.inspector.stabilization': 'Estabilização',
  'studio.inspector.stabOff': 'Desligada',
  'studio.inspector.stabSmooth': 'Suave',
  'studio.inspector.stabStrong': 'Forte',
  'studio.inspector.openTracking': 'Abrir Tracking',
  'studio.inspector.colorTitle': 'Cor & Aparência',
  'studio.inspector.openScopes': 'Abrir Scopes',
  'studio.inspector.openColorWheels': 'Rodas de Cor & HSL',
  'studio.inspector.exposure': 'Exposição',
  'studio.inspector.contrast': 'Contraste',
  'studio.inspector.saturation': 'Saturação',
  'studio.inspector.temperature': 'Temperatura',
  'studio.inspector.audioTitle': 'Áudio do Clipe',
  'studio.inspector.volume': 'Volume',
  'studio.inspector.pan': 'Pan',
  'studio.inspector.mute': 'Mudo',
  'studio.inspector.solo': 'Solo',
  'studio.inspector.openMixer': 'Abrir Mixer Completo',
  'studio.inspector.emptyTitle': 'Nenhum clipe selecionado',
  'studio.inspector.emptySubtitle': 'Clique em um clipe na timeline para ajustar escala, velocidade, cor e áudio.',
  'studio.inspector.selectFirstClip': 'Selecionar primeiro clipe',

  // Timeline (Stitch 5 pills)
  'studio.timeline.move': 'Mover',
  'studio.timeline.split': 'Dividir (B)',
  'studio.timeline.remove': 'Remover',
  'studio.timeline.snap': 'Snap',
  'studio.timeline.addTrack': 'Faixa',

  // Mobile 4-tab bar
  'studio.mobile.tabCut': 'Corte',
  'studio.mobile.tabColor': 'Cor & LUT',
  'studio.mobile.tabStabilize': 'Estabilizar',
  'studio.mobile.tabAudio': 'Áudio',

  // Export Modal live job tracking
  'studio.export.title': 'Exportar Projeto',
  'studio.export.formatCodec': 'Formato e Codec',
  'studio.export.resolution': 'Resolução',
  'studio.export.framerate': 'Taxa de Quadros',
  'studio.export.renderAndExport': 'Renderizar e exportar',
  'studio.export.jobQueued': 'Na fila de renderização',
  'studio.export.jobRunning': 'Renderizando vídeo',
  'studio.export.jobCompleted': 'Exportação concluída',
  'studio.export.jobFailed': 'Falha na exportação',
  'studio.export.jobCancelled': 'Exportação cancelada',
  'studio.export.downloadMp4': 'Baixar MP4',
  'studio.export.cancelRender': 'Cancelar render',
  'studio.export.newExport': 'Nova exportação',
  'studio.export.stageLabel': 'Etapa: {stage}',

  // Settings Modal
  'studio.settings.title': 'Ajustes & Desempenho',
  'studio.settings.perfTitle': 'Perfil de Desempenho (WebGL2)',
  'studio.settings.perfSubtitle': 'Equilibra fluidez de 60 fps e consumo de recursos.',
  'studio.settings.offlineTitle': 'Armazenamento Offline & Proxies',
  'studio.settings.openCodecs': 'Abrir Central de Codecs & Proxies',
  'studio.settings.saveProject': 'Salvar Projeto',
} as const;

export const S3_STITCH_THEME_EN_US: Record<keyof typeof S3_STITCH_THEME_PT_BR, string> = {
  'studio.theme.light': 'Daylight Light',
  'studio.theme.dark': 'Studio Dark',
  'studio.theme.lightShort': 'Daylight',
  'studio.theme.darkShort': 'Dark',
  'studio.theme.toggle': 'Toggle Light/Dark theme',
  'studio.theme.appearance': 'Studio Appearance',

  // Header & Save feedback
  'studio.header.saved': 'Saved',
  'studio.header.unsaved': 'Unsaved changes',
  'studio.header.undoTooltip': 'Undo (Ctrl+Z)',
  'studio.header.redoTooltip': 'Redo (Ctrl+Shift+Z)',
  'studio.header.exportBtn': 'Export',
  'studio.header.settingsBtn': 'Settings',
  'studio.header.newProjectTitle': 'Untitled Project',

  // Stitch Left Category Rail
  'studio.rail.media': 'Media',
  'studio.rail.audio': 'Audio',
  'studio.rail.text': 'Text',
  'studio.rail.cuts': 'Cuts',
  'studio.rail.filters': 'Filters',
  'studio.rail.effects': 'Effects',

  // Compact Media Bin (Stitch left rail)
  'studio.mediabin.compactTitle': 'Project Media',
  'studio.mediabin.importBtn': 'Import',
  'studio.mediabin.galleryBtn': 'Gallery',
  'studio.mediabin.searchPlaceholder': 'Search files...',
  'studio.mediabin.dropHint': 'Import videos, photos, or audio to start',
  'studio.mediabin.addToTimeline': 'Add to timeline',
  'studio.mediabin.inTimeline': 'On timeline',
  'studio.mediabin.filtersToggle': 'Folders & Proxies',

  // Stage & Transport
  'studio.stage.emptyTitle': 'No media at playhead',
  'studio.stage.emptySubtitle': 'Import a video or photo on the left and click + to preview it here',
  'studio.stage.originalBtn': 'Original',
  'studio.stage.fullscreenBtn': 'Fullscreen',

  // Inspector (Stitch 3-tab right panel)
  'studio.inspector.selectedClip': 'Selected Clip',
  'studio.inspector.tabVideo': 'Video',
  'studio.inspector.tabColor': 'Color',
  'studio.inspector.tabAudio': 'Audio',
  'studio.inspector.framingTitle': 'Framing & Rhythm',
  'studio.inspector.scale': 'Scale',
  'studio.inspector.speed': 'Speed',
  'studio.inspector.opacity': 'Opacity',
  'studio.inspector.stabilization': 'Stabilization',
  'studio.inspector.stabOff': 'Off',
  'studio.inspector.stabSmooth': 'Smooth',
  'studio.inspector.stabStrong': 'Strong',
  'studio.inspector.openTracking': 'Open Tracking',
  'studio.inspector.colorTitle': 'Color & Look',
  'studio.inspector.openScopes': 'Open Scopes',
  'studio.inspector.openColorWheels': 'Color Wheels & HSL',
  'studio.inspector.exposure': 'Exposure',
  'studio.inspector.contrast': 'Contrast',
  'studio.inspector.saturation': 'Saturation',
  'studio.inspector.temperature': 'Temperature',
  'studio.inspector.audioTitle': 'Clip Audio',
  'studio.inspector.volume': 'Volume',
  'studio.inspector.pan': 'Pan',
  'studio.inspector.mute': 'Mute',
  'studio.inspector.solo': 'Solo',
  'studio.inspector.openMixer': 'Open Full Mixer',
  'studio.inspector.emptyTitle': 'No clip selected',
  'studio.inspector.emptySubtitle': 'Click a clip on the timeline to adjust scale, speed, color, and audio.',
  'studio.inspector.selectFirstClip': 'Select first clip',

  // Timeline (Stitch 5 pills)
  'studio.timeline.move': 'Move',
  'studio.timeline.split': 'Split (B)',
  'studio.timeline.remove': 'Remove',
  'studio.timeline.snap': 'Snap',
  'studio.timeline.addTrack': 'Track',

  // Mobile 4-tab bar
  'studio.mobile.tabCut': 'Cut',
  'studio.mobile.tabColor': 'Color & LUT',
  'studio.mobile.tabStabilize': 'Stabilize',
  'studio.mobile.tabAudio': 'Audio',

  // Export Modal live job tracking
  'studio.export.title': 'Export Project',
  'studio.export.formatCodec': 'Format & Codec',
  'studio.export.resolution': 'Resolution',
  'studio.export.framerate': 'Frame Rate',
  'studio.export.renderAndExport': 'Render & Export',
  'studio.export.jobQueued': 'Queued for rendering',
  'studio.export.jobRunning': 'Rendering video',
  'studio.export.jobCompleted': 'Export completed',
  'studio.export.jobFailed': 'Export failed',
  'studio.export.jobCancelled': 'Export cancelled',
  'studio.export.downloadMp4': 'Download MP4',
  'studio.export.cancelRender': 'Cancel render',
  'studio.export.newExport': 'New export',
  'studio.export.stageLabel': 'Stage: {stage}',

  // Settings Modal
  'studio.settings.title': 'Settings & Performance',
  'studio.settings.perfTitle': 'Performance Profile (WebGL2)',
  'studio.settings.perfSubtitle': 'Balances 60 fps fluidity and resource usage.',
  'studio.settings.offlineTitle': 'Offline Storage & Proxies',
  'studio.settings.openCodecs': 'Open Codecs & Proxies Center',
  'studio.settings.saveProject': 'Save Project',
};
