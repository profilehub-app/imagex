/**
 * Bilingual i18n fragment (`pt-BR` / `en-US`) for IMAGEX Studio Sprint 3 (Workstream 2 — F2):
 * - Scene Split (`scdet`)
 * - 2-Pass Vidstab Stabilization (`vidstabdetect` + `vidstabtransform`)
 * - Motion / Camera Tracking with 1-Euro adaptive filter
 *
 * Conventions:
 * - 100% key parity between `S3_TRACKING_STABILIZE_PT_BR` and `S3_TRACKING_STABILIZE_EN_US`.
 * - 100% single-brace `{var}` interpolation (never double-brace syntax).
 */

export type S3TrackingLanguage = 'pt-BR' | 'en-US';

export const S3_TRACKING_STABILIZE_PT_BR = {
  // === Panel Header & Tabs ===
  'studio.tracking.panelTitle': 'Tracking, Cortes & Estabilização',
  'studio.tracking.panelSubtitle': 'Detecção de cenas, estabilização 2-pass e rastreamento com filtro 1-Euro',
  'studio.tracking.tabSceneSplit': 'Cortes de Cena',
  'studio.tracking.tabStabilize': 'Estabilização',
  'studio.tracking.tabMotionTrack': 'Motion Tracking',
  'studio.tracking.noClipSelected': 'Selecione um clipe de vídeo na timeline para analisar.',
  'studio.tracking.processing': 'Processando...',
  'studio.tracking.errorGeneric': 'Não foi possível concluir a operação: {message}',

  // === Scene Split (scdet) ===
  'studio.tracking.scene.title': 'Detecção Automática de Cortes (scdet)',
  'studio.tracking.scene.threshold': 'Sensibilidade de corte (Threshold)',
  'studio.tracking.scene.thresholdHint': 'Valores menores detectam mais cortes; padrão recomendado: {value}',
  'studio.tracking.scene.minDuration': 'Duração mínima da cena ({ms} ms)',
  'studio.tracking.scene.runButton': 'Detectar Cortes de Cena',
  'studio.tracking.scene.running': 'Analisando cortes...',
  'studio.tracking.scene.foundSummary': '{cuts} cortes detectados ({scenes} cenas)',
  'studio.tracking.scene.emptyResult': 'Nenhum corte de cena encontrado com o threshold atual.',
  'studio.tracking.scene.segmentLabel': 'Cena {index}',
  'studio.tracking.scene.scoreBadge': 'Score {score}',
  'studio.tracking.scene.applyCuts': 'Aplicar {count} Cortes na Timeline',
  'studio.tracking.scene.seekToCut': 'Ir para {time}',

  // === 2-Pass Vidstab Stabilization ===
  'studio.tracking.stab.title': 'Estabilização 2-Pass (Vidstab)',
  'studio.tracking.stab.shakiness': 'Trepidação (Shakiness)',
  'studio.tracking.stab.accuracy': 'Precisão (Accuracy)',
  'studio.tracking.stab.smoothing': 'Suavização (Smoothing)',
  'studio.tracking.stab.zoom': 'Zoom ({percent}%)',
  'studio.tracking.stab.optzoom': 'Auto-Zoom Adaptativo',
  'studio.tracking.stab.optzoomOff': 'Desligado (0)',
  'studio.tracking.stab.optzoomStatic': 'Estático (1)',
  'studio.tracking.stab.optzoomAdaptive': 'Dinâmico (2)',
  'studio.tracking.stab.crop': 'Preenchimento de Bordas',
  'studio.tracking.stab.cropKeep': 'Manter bordas (Keep)',
  'studio.tracking.stab.cropBlack': 'Bordas pretas (Black)',
  'studio.tracking.stab.tripod': 'Modo Tripé (Câmera fixa)',
  'studio.tracking.stab.unsharp': 'Nitidez compensatória leve (Unsharp)',
  'studio.tracking.stab.runButton': 'Estabilizar Vídeo (2-Pass)',
  'studio.tracking.stab.running': 'Executando Pass 1 + Pass 2...',
  'studio.tracking.stab.previewTitle': 'Prévia Estabilizada ({stabId})',
  'studio.tracking.stab.applyButton': 'Aplicar Estabilização ao Clipe',
  'studio.tracking.stab.readyBadge': 'Pronto para exportação',

  // === Motion / Camera Tracking (1-Euro) ===
  'studio.tracking.motion.title': 'Rastreamento de Movimento (1-Euro)',
  'studio.tracking.motion.mode': 'Modo de Rastreamento',
  'studio.tracking.motion.modePoint': 'Ponto',
  'studio.tracking.motion.modeRegion': 'Região (Caixa)',
  'studio.tracking.motion.modePlanar': 'Planar (4 Pontos)',
  'studio.tracking.motion.regionBox': 'Região Inicial Normalizada (0..1)',
  'studio.tracking.motion.boxX': 'Posição X',
  'studio.tracking.motion.boxY': 'Posição Y',
  'studio.tracking.motion.boxW': 'Largura',
  'studio.tracking.motion.boxH': 'Altura',
  'studio.tracking.motion.oneEuroSection': 'Filtro Adaptativo 1-Euro',
  'studio.tracking.motion.minCutoff': 'Min Cutoff ({value} Hz)',
  'studio.tracking.motion.beta': 'Beta / Responsividade ({value})',
  'studio.tracking.motion.dCutoff': 'Derivada Cutoff ({value} Hz)',
  'studio.tracking.motion.sampleFps': 'Taxa de Amostragem ({fps} FPS)',
  'studio.tracking.motion.runButton': 'Rastrear Movimento',
  'studio.tracking.motion.running': 'Rastreando quadros...',
  'studio.tracking.motion.resultSummary': '{count} keyframes gerados ({backend})',
  'studio.tracking.motion.applyButton': 'Ancorar Overlay ao Track',
  'studio.tracking.motion.resetOneEuro': 'Padrão 1-Euro',
} as const;

export type S3TrackingTranslationKey = keyof typeof S3_TRACKING_STABILIZE_PT_BR;

export const S3_TRACKING_STABILIZE_EN_US: Record<S3TrackingTranslationKey, string> = {
  // === Panel Header & Tabs ===
  'studio.tracking.panelTitle': 'Tracking, Scene Split & Stabilization',
  'studio.tracking.panelSubtitle': 'Scene cut detection, 2-pass stabilization, and 1-Euro motion tracking',
  'studio.tracking.tabSceneSplit': 'Scene Split',
  'studio.tracking.tabStabilize': 'Stabilize',
  'studio.tracking.tabMotionTrack': 'Motion Tracking',
  'studio.tracking.noClipSelected': 'Select a video clip on the timeline to analyze.',
  'studio.tracking.processing': 'Processing...',
  'studio.tracking.errorGeneric': 'Could not complete operation: {message}',

  // === Scene Split (scdet) ===
  'studio.tracking.scene.title': 'Automatic Scene Cut Detection (scdet)',
  'studio.tracking.scene.threshold': 'Cut Sensitivity (Threshold)',
  'studio.tracking.scene.thresholdHint': 'Lower values detect more cuts; recommended default: {value}',
  'studio.tracking.scene.minDuration': 'Minimum scene duration ({ms} ms)',
  'studio.tracking.scene.runButton': 'Detect Scene Cuts',
  'studio.tracking.scene.running': 'Analyzing cuts...',
  'studio.tracking.scene.foundSummary': '{cuts} cuts detected ({scenes} scenes)',
  'studio.tracking.scene.emptyResult': 'No scene cuts found with the current threshold.',
  'studio.tracking.scene.segmentLabel': 'Scene {index}',
  'studio.tracking.scene.scoreBadge': 'Score {score}',
  'studio.tracking.scene.applyCuts': 'Apply {count} Cuts to Timeline',
  'studio.tracking.scene.seekToCut': 'Seek to {time}',

  // === 2-Pass Vidstab Stabilization ===
  'studio.tracking.stab.title': '2-Pass Stabilization (Vidstab)',
  'studio.tracking.stab.shakiness': 'Shakiness',
  'studio.tracking.stab.accuracy': 'Accuracy',
  'studio.tracking.stab.smoothing': 'Smoothing',
  'studio.tracking.stab.zoom': 'Zoom ({percent}%)',
  'studio.tracking.stab.optzoom': 'Adaptive Auto-Zoom',
  'studio.tracking.stab.optzoomOff': 'Off (0)',
  'studio.tracking.stab.optzoomStatic': 'Static (1)',
  'studio.tracking.stab.optzoomAdaptive': 'Dynamic (2)',
  'studio.tracking.stab.crop': 'Border Fill',
  'studio.tracking.stab.cropKeep': 'Keep edges (Keep)',
  'studio.tracking.stab.cropBlack': 'Black borders (Black)',
  'studio.tracking.stab.tripod': 'Tripod Mode (Locked camera)',
  'studio.tracking.stab.unsharp': 'Light compensatory sharpening (Unsharp)',
  'studio.tracking.stab.runButton': 'Stabilize Video (2-Pass)',
  'studio.tracking.stab.running': 'Running Pass 1 + Pass 2...',
  'studio.tracking.stab.previewTitle': 'Stabilized Preview ({stabId})',
  'studio.tracking.stab.applyButton': 'Apply Stabilization to Clip',
  'studio.tracking.stab.readyBadge': 'Export ready',

  // === Motion / Camera Tracking (1-Euro) ===
  'studio.tracking.motion.title': 'Motion Tracking (1-Euro)',
  'studio.tracking.motion.mode': 'Tracking Mode',
  'studio.tracking.motion.modePoint': 'Point',
  'studio.tracking.motion.modeRegion': 'Region (Box)',
  'studio.tracking.motion.modePlanar': 'Planar (4-Point)',
  'studio.tracking.motion.regionBox': 'Initial Normalized Region (0..1)',
  'studio.tracking.motion.boxX': 'Position X',
  'studio.tracking.motion.boxY': 'Position Y',
  'studio.tracking.motion.boxW': 'Width',
  'studio.tracking.motion.boxH': 'Height',
  'studio.tracking.motion.oneEuroSection': '1-Euro Adaptive Filter',
  'studio.tracking.motion.minCutoff': 'Min Cutoff ({value} Hz)',
  'studio.tracking.motion.beta': 'Beta / Responsiveness ({value})',
  'studio.tracking.motion.dCutoff': 'Derivative Cutoff ({value} Hz)',
  'studio.tracking.motion.sampleFps': 'Sample Rate ({fps} FPS)',
  'studio.tracking.motion.runButton': 'Track Motion',
  'studio.tracking.motion.running': 'Tracking frames...',
  'studio.tracking.motion.resultSummary': '{count} keyframes generated ({backend})',
  'studio.tracking.motion.applyButton': 'Anchor Overlay to Track',
  'studio.tracking.motion.resetOneEuro': 'Reset 1-Euro',
};

export const S3_TRACKING_STABILIZE_TRANSLATIONS: Record<
  S3TrackingLanguage,
  Record<S3TrackingTranslationKey, string>
> = {
  'pt-BR': S3_TRACKING_STABILIZE_PT_BR,
  'en-US': S3_TRACKING_STABILIZE_EN_US,
};

export function tS3Tracking(
  lang: S3TrackingLanguage,
  key: S3TrackingTranslationKey,
  params?: Record<string, string | number>
): string {
  const dict = S3_TRACKING_STABILIZE_TRANSLATIONS[lang] ?? S3_TRACKING_STABILIZE_TRANSLATIONS['pt-BR'];
  let template = dict[key] ?? S3_TRACKING_STABILIZE_TRANSLATIONS['en-US'][key] ?? String(key);
  if (params) {
    for (const [paramKey, value] of Object.entries(params)) {
      template = template.replace(new RegExp(`\\{${paramKey}\\}`, 'g'), String(value));
    }
  }
  return template;
}
