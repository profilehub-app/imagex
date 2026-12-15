/**
 * Bilingual i18n fragment (`pt-BR` / `en-US`) for IMAGEX Studio Sprint 3 (Workstream 3):
 * - Speed Ramp (linear presets & control points, pitch preservation)
 * - Optical Flow (Frame Blending, MCI, RIFE ONNX hook) & Synthetic Motion Blur
 * - Video Restoration (Deflicker, Denoise hqdn3d/nlmeans, Video Enhancer Fast vs HD AI)
 * - 3-second Preview Sample generator & cache status
 *
 * Conventions:
 * - 100% key parity between `S3_RESTORATION_SPEED_TRANSLATIONS_PT_BR` and `S3_RESTORATION_SPEED_TRANSLATIONS_EN_US`.
 * - 100% single-brace `{var}` interpolation (zero double-brace syntax).
 */

export type S3RestorationSpeedLanguage = 'pt-BR' | 'en-US';

export const S3_RESTORATION_SPEED_TRANSLATIONS_PT_BR = {
  // === Panel Header & Tabs ===
  'studio.s3.panelTitle': 'Velocidade, Optical Flow e Restauração',
  'studio.s3.panelSubtitle': 'Speed Ramp linear, interpolação de quadros e melhoria de vídeo',
  'studio.s3.tabSpeed': 'Velocidade & Fluxo',
  'studio.s3.tabRestoration': 'Restauração & AI',

  // === Speed Ramp ===
  'studio.s3.speedRampTitle': 'Speed Ramp (Linear)',
  'studio.s3.speedRampEnabled': 'Ativar Speed Ramp',
  'studio.s3.presetLabel': 'Preset de Curva',
  'studio.s3.presetMontage': 'Montagem',
  'studio.s3.presetHero': 'Hero',
  'studio.s3.presetBullet': 'Bullet Time',
  'studio.s3.presetJumpCut': 'Jump Cut',
  'studio.s3.presetFlashIn': 'Flash In',
  'studio.s3.presetFlashOut': 'Flash Out',
  'studio.s3.presetCustom': 'Personalizado',
  'studio.s3.preservePitch': 'Preservar tom do áudio (pitch)',
  'studio.s3.pointsTitle': 'Pontos Lineares ({count})',
  'studio.s3.addPoint': 'Adicionar Ponto',
  'studio.s3.removePoint': 'Remover',
  'studio.s3.timeLabel': 'Tempo (s)',
  'studio.s3.speedLabel': 'Velocidade ({speed}x)',
  'studio.s3.sourceDuration': 'Original: {sec}s',
  'studio.s3.outputDuration': 'Resultante: {sec}s',
  'studio.s3.avgSpeed': 'Média: {speed}x',
  'studio.s3.bezierHint': 'Curvas Bezier suaves acoplam na Sprint 8.',

  // === Optical Flow ===
  'studio.s3.opticalFlowTitle': 'Optical Flow',
  'studio.s3.opticalFlowMode': 'Modo de Interpolação',
  'studio.s3.ofNone': 'Desativado',
  'studio.s3.ofBlend': 'Frame Blending',
  'studio.s3.ofMci': 'Optical Flow (MCI)',
  'studio.s3.ofRife': 'RIFE ONNX (AI)',
  'studio.s3.targetFps': 'FPS Alvo ({fps} fps)',
  'studio.s3.rifeFallbackHint': 'Se o modelo RIFE ONNX não estiver instalado, o motor usa Optical Flow MCI automaticamente.',

  // === Synthetic Motion Blur ===
  'studio.s3.motionBlurTitle': 'Motion Blur Sintético',
  'studio.s3.motionBlurEnabled': 'Ativar Motion Blur',
  'studio.s3.shutterAngle': 'Ângulo do Obturador ({angle}°)',
  'studio.s3.samplesLabel': 'Amostras ({samples})',

  // === Deflicker ===
  'studio.s3.deflickerTitle': 'Deflicker (Anti-Cintilação)',
  'studio.s3.deflickerEnabled': 'Ativar Deflicker',
  'studio.s3.deflickerSize': 'Janela ({frames} quadros)',
  'studio.s3.deflickerMode': 'Modo de Média',
  'studio.s3.deflickerAm': 'Aritmética (am)',
  'studio.s3.deflickerGm': 'Geométrica (gm)',
  'studio.s3.deflickerHm': 'Harmônica (hm)',
  'studio.s3.deflickerQmean': 'Quadrática (qmean)',
  'studio.s3.deflickerCm': 'Cúbica (cm)',
  'studio.s3.deflickerPm': 'Potência (pm)',
  'studio.s3.deflickerMedian': 'Mediana (median)',

  // === Denoise ===
  'studio.s3.denoiseTitle': 'Redução de Ruído (Denoise)',
  'studio.s3.denoiseMode': 'Algoritmo',
  'studio.s3.denoiseNone': 'Desativado',
  'studio.s3.denoiseHqdn3d': 'Rápido (hqdn3d)',
  'studio.s3.denoiseNlmeans': 'Alta Qualidade (nlmeans)',
  'studio.s3.lumaSpatial': 'Luma Espacial ({value})',
  'studio.s3.chromaSpatial': 'Croma Espacial ({value})',
  'studio.s3.lumaTmp': 'Luma Temporal ({value})',
  'studio.s3.nlmeansStrength': 'Força NL-Means ({value})',
  'studio.s3.nlmeansPatch': 'Patch ({value} px)',
  'studio.s3.nlmeansResearch': 'Janela de Busca ({value} px)',

  // === Video Enhancer ===
  'studio.s3.enhancerTitle': 'Video Enhancer & AI Upscale',
  'studio.s3.enhancerMode': 'Modo de Melhoria',
  'studio.s3.enhancerNone': 'Desativado',
  'studio.s3.enhancerFast': 'Modo Rápido (Unsharp + Microcontraste)',
  'studio.s3.enhancerHdAi': 'HD AI Upscale (ONNX Tiled 256×256)',
  'studio.s3.lumaSharpen': 'Nitidez Luma ({value})',
  'studio.s3.microContrast': 'Microcontraste ({value}x)',
  'studio.s3.aiModelLabel': 'Modelo ONNX',
  'studio.s3.scaleFactorLabel': 'Escala ({scale}x)',
  'studio.s3.aiFallbackNotice': 'Tiling 256×256 com overlap de 16px. Se o modelo não estiver instalado, aplica fallback seguro para Modo Rápido + Lanczos.',

  // === Preview 3s ===
  'studio.s3.previewTitle': 'Prévia de 3 Segundos',
  'studio.s3.generatePreview': 'Gerar Prévia 3s',
  'studio.s3.generatingPreview': 'Gerando prévia...',
  'studio.s3.previewCached': 'Em cache (reutilizado)',
  'studio.s3.previewFresh': 'Recém renderizado ({sec}s)',
  'studio.s3.previewError': 'Falha ao gerar prévia: {message}',
  'studio.s3.previewMissingSource': 'Selecione um clipe com arquivo de origem para gerar a prévia.',
  'studio.s3.fallbackWarning': 'Fallback aplicado: {note}',
  'studio.s3.resetDefaults': 'Restaurar Padrão',
} as const;

export const S3_RESTORATION_SPEED_TRANSLATIONS_EN_US: Record<
  keyof typeof S3_RESTORATION_SPEED_TRANSLATIONS_PT_BR,
  string
> = {
  // === Panel Header & Tabs ===
  'studio.s3.panelTitle': 'Speed, Optical Flow & Restoration',
  'studio.s3.panelSubtitle': 'Linear Speed Ramp, frame interpolation, and video enhancement',
  'studio.s3.tabSpeed': 'Speed & Flow',
  'studio.s3.tabRestoration': 'Restoration & AI',

  // === Speed Ramp ===
  'studio.s3.speedRampTitle': 'Speed Ramp (Linear)',
  'studio.s3.speedRampEnabled': 'Enable Speed Ramp',
  'studio.s3.presetLabel': 'Curve Preset',
  'studio.s3.presetMontage': 'Montage',
  'studio.s3.presetHero': 'Hero',
  'studio.s3.presetBullet': 'Bullet Time',
  'studio.s3.presetJumpCut': 'Jump Cut',
  'studio.s3.presetFlashIn': 'Flash In',
  'studio.s3.presetFlashOut': 'Flash Out',
  'studio.s3.presetCustom': 'Custom',
  'studio.s3.preservePitch': 'Preserve audio pitch',
  'studio.s3.pointsTitle': 'Linear Points ({count})',
  'studio.s3.addPoint': 'Add Point',
  'studio.s3.removePoint': 'Remove',
  'studio.s3.timeLabel': 'Time (s)',
  'studio.s3.speedLabel': 'Speed ({speed}x)',
  'studio.s3.sourceDuration': 'Source: {sec}s',
  'studio.s3.outputDuration': 'Output: {sec}s',
  'studio.s3.avgSpeed': 'Average: {speed}x',
  'studio.s3.bezierHint': 'Smooth Bezier curves couple in Sprint 8.',

  // === Optical Flow ===
  'studio.s3.opticalFlowTitle': 'Optical Flow',
  'studio.s3.opticalFlowMode': 'Interpolation Mode',
  'studio.s3.ofNone': 'Disabled',
  'studio.s3.ofBlend': 'Frame Blending',
  'studio.s3.ofMci': 'Optical Flow (MCI)',
  'studio.s3.ofRife': 'RIFE ONNX (AI)',
  'studio.s3.targetFps': 'Target FPS ({fps} fps)',
  'studio.s3.rifeFallbackHint': 'If the RIFE ONNX model is not installed, the engine automatically falls back to Optical Flow MCI.',

  // === Synthetic Motion Blur ===
  'studio.s3.motionBlurTitle': 'Synthetic Motion Blur',
  'studio.s3.motionBlurEnabled': 'Enable Motion Blur',
  'studio.s3.shutterAngle': 'Shutter Angle ({angle}°)',
  'studio.s3.samplesLabel': 'Samples ({samples})',

  // === Deflicker ===
  'studio.s3.deflickerTitle': 'Deflicker',
  'studio.s3.deflickerEnabled': 'Enable Deflicker',
  'studio.s3.deflickerSize': 'Window ({frames} frames)',
  'studio.s3.deflickerMode': 'Averaging Mode',
  'studio.s3.deflickerAm': 'Arithmetic (am)',
  'studio.s3.deflickerGm': 'Geometric (gm)',
  'studio.s3.deflickerHm': 'Harmonic (hm)',
  'studio.s3.deflickerQmean': 'Quadratic (qmean)',
  'studio.s3.deflickerCm': 'Cubic (cm)',
  'studio.s3.deflickerPm': 'Power (pm)',
  'studio.s3.deflickerMedian': 'Median (median)',

  // === Denoise ===
  'studio.s3.denoiseTitle': 'Noise Reduction (Denoise)',
  'studio.s3.denoiseMode': 'Algorithm',
  'studio.s3.denoiseNone': 'Disabled',
  'studio.s3.denoiseHqdn3d': 'Fast (hqdn3d)',
  'studio.s3.denoiseNlmeans': 'High Quality (nlmeans)',
  'studio.s3.lumaSpatial': 'Luma Spatial ({value})',
  'studio.s3.chromaSpatial': 'Chroma Spatial ({value})',
  'studio.s3.lumaTmp': 'Luma Temporal ({value})',
  'studio.s3.nlmeansStrength': 'NL-Means Strength ({value})',
  'studio.s3.nlmeansPatch': 'Patch ({value} px)',
  'studio.s3.nlmeansResearch': 'Search Window ({value} px)',

  // === Video Enhancer ===
  'studio.s3.enhancerTitle': 'Video Enhancer & AI Upscale',
  'studio.s3.enhancerMode': 'Enhancement Mode',
  'studio.s3.enhancerNone': 'Disabled',
  'studio.s3.enhancerFast': 'Fast Mode (Unsharp + Micro-contrast)',
  'studio.s3.enhancerHdAi': 'HD AI Upscale (ONNX Tiled 256×256)',
  'studio.s3.lumaSharpen': 'Luma Sharpen ({value})',
  'studio.s3.microContrast': 'Micro-contrast ({value}x)',
  'studio.s3.aiModelLabel': 'ONNX Model',
  'studio.s3.scaleFactorLabel': 'Scale ({scale}x)',
  'studio.s3.aiFallbackNotice': '256×256 tiling with 16px overlap. If the model is not installed, falls back gracefully to Fast Mode + Lanczos.',

  // === Preview 3s ===
  'studio.s3.previewTitle': '3-Second Preview Sample',
  'studio.s3.generatePreview': 'Generate 3s Preview',
  'studio.s3.generatingPreview': 'Generating preview...',
  'studio.s3.previewCached': 'Cached (reused)',
  'studio.s3.previewFresh': 'Freshly rendered ({sec}s)',
  'studio.s3.previewError': 'Failed to generate preview: {message}',
  'studio.s3.previewMissingSource': 'Select a clip with a source file to generate a preview sample.',
  'studio.s3.fallbackWarning': 'Fallback applied: {note}',
  'studio.s3.resetDefaults': 'Reset Defaults',
};

export type S3RestorationSpeedTranslationKey =
  keyof typeof S3_RESTORATION_SPEED_TRANSLATIONS_PT_BR;

export function tS3RestorationSpeed(
  lang: S3RestorationSpeedLanguage,
  key: S3RestorationSpeedTranslationKey,
  params?: Record<string, string | number>
): string {
  const dict =
    lang === 'en-US'
      ? S3_RESTORATION_SPEED_TRANSLATIONS_EN_US
      : S3_RESTORATION_SPEED_TRANSLATIONS_PT_BR;
  let template = dict[key] ?? S3_RESTORATION_SPEED_TRANSLATIONS_EN_US[key] ?? String(key);
  if (params) {
    for (const [paramKey, value] of Object.entries(params)) {
      template = template.replace(new RegExp(`\\{${paramKey}\\}`, 'g'), String(value));
    }
  }
  return template;
}
