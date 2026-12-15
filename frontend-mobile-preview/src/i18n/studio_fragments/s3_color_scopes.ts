/**
 * Bilingual i18n fragment (`pt-BR` / `en-US`) for IMAGEX Studio Sprint 3 (Workstream 1):
 * - Color Grading Pro (Primary, Color Wheels, 8-Channel HSL, RGB/Luma Curves, .cube 3D LUTs, Color Match I-04)
 * - Video Scopes (B-12: Waveform, RGB Parade, Vectorscope + Skin-Tone Line, Histogram, Quad 2x2, Zebra)
 * - Viewport Overlays (B-13: Rulers, Draggable Guides, Safe Zones, Social UI Zones; B-14: Before/After Wipe)
 *
 * Conventions:
 * - 100% key parity between `S3_COLOR_SCOPES_TRANSLATIONS_PT_BR` and `S3_COLOR_SCOPES_TRANSLATIONS_EN_US`.
 * - 100% single-brace `{var}` interpolation (never double-brace syntax).
 */

export type S3ColorScopesLanguage = 'pt-BR' | 'en-US';

export const S3_COLOR_SCOPES_TRANSLATIONS_PT_BR = {
  // === Color Grading Panel ===
  'studio.color.title': 'Color Grading Pro',
  'studio.color.subtitle': 'Correção primária, rodas, HSL 8 canais, curvas, LUTs .cube e Color Match',
  'studio.color.enabled': 'Ativo',
  'studio.color.bypassed': 'Bypass',
  'studio.color.toggleBypass': 'Alternar bypass de cor',
  'studio.color.resetAll': 'Resetar tudo',
  'studio.color.resetSection': 'Resetar seção',
  'studio.color.tabPrimary': 'Primárias',
  'studio.color.tabWheels': 'Rodas',
  'studio.color.tabHsl': 'HSL',
  'studio.color.tabCurves': 'Curvas',
  'studio.color.tabLut': 'LUT .cube',
  'studio.color.tabMatch': 'Color Match',

  // Primary Controls
  'studio.color.exposure': 'Exposição',
  'studio.color.contrast': 'Contraste',
  'studio.color.highlights': 'Realces',
  'studio.color.shadows': 'Sombras',
  'studio.color.whites': 'Brancos',
  'studio.color.blacks': 'Pretos',
  'studio.color.temperature': 'Temperatura',
  'studio.color.tint': 'Matiz (Tint)',
  'studio.color.saturation': 'Saturação',
  'studio.color.vibrance': 'Vibração',
  'studio.color.vignette': 'Vinheta',

  // Color Wheels
  'studio.color.wheelLift': 'Lift (Sombras)',
  'studio.color.wheelGamma': 'Gamma (Meios-tons)',
  'studio.color.wheelGain': 'Gain (Altas luzes)',
  'studio.color.wheelOffset': 'Offset (Global)',
  'studio.color.wheelLuma': 'Luma',
  'studio.color.wheelReset': 'Resetar roda {wheel}',
  'studio.color.wheelHint': 'Arraste o ponto central para ajustar cor · Clique duplo para resetar',

  // HSL 8-Channel
  'studio.color.hslRed': 'Vermelho',
  'studio.color.hslOrange': 'Laranja',
  'studio.color.hslYellow': 'Amarelo',
  'studio.color.hslGreen': 'Verde',
  'studio.color.hslAqua': 'Ciano',
  'studio.color.hslBlue': 'Azul',
  'studio.color.hslPurple': 'Roxo',
  'studio.color.hslMagenta': 'Magenta',
  'studio.color.hslHue': 'Matiz',
  'studio.color.hslSaturation': 'Saturação',
  'studio.color.hslLuminance': 'Luminância',
  'studio.color.hslResetChannel': 'Resetar {channel}',

  // Curves
  'studio.color.curveLuma': 'Luma',
  'studio.color.curveRed': 'Vermelho',
  'studio.color.curveGreen': 'Verde',
  'studio.color.curveBlue': 'Azul',
  'studio.color.curveHint': 'Clique na curva para adicionar ponto · Clique duplo para remover',
  'studio.color.curvePointsCount': '{count} pontos',

  // LUT .cube
  'studio.color.lutSelectLabel': 'LUT 3D instalada',
  'studio.color.lutNone': 'Nenhuma LUT selecionada',
  'studio.color.lutImport': 'Importar .cube',
  'studio.color.lutImporting': 'Importando...',
  'studio.color.lutIntensity': 'Intensidade',
  'studio.color.lutEnable': 'Aplicar LUT',
  'studio.color.lutSizeBadge': 'Grade {size}³',
  'studio.color.lutInvalid': 'Arquivo .cube inválido: {reason}',
  'studio.color.lutEmptyLibrary': 'Nenhuma LUT .cube na biblioteca. Importe um arquivo para começar.',

  // Color Match I-04
  'studio.color.matchTitle': 'Color Match Cross-Camera (Lab)',
  'studio.color.matchSubtitle': 'Transfere estatísticas de cor em espaço CIE Lab entre câmeras ou referências',
  'studio.color.matchMethod': 'Método',
  'studio.color.matchMethodReinhard': 'Reinhard Lab (Média/Desvio)',
  'studio.color.matchMethodMoment': 'Moment + Histograma Lab',
  'studio.color.matchStrength': 'Força da correspondência',
  'studio.color.matchReferenceUpload': 'Carregar imagem de referência',
  'studio.color.matchReferenceLabel': 'Referência: {name}',
  'studio.color.matchApply': 'Aplicar Color Match',
  'studio.color.matchApplying': 'Calculando correspondência...',
  'studio.color.matchClear': 'Limpar Match',
  'studio.color.matchStatsReady': 'Estatísticas Lab prontas (força {percent}%)',
  'studio.color.matchNoReference': 'Selecione uma imagem de referência para calcular o Color Match.',
  'studio.color.matchError': 'Falha ao calcular Color Match: {reason}',

  // === Video Scopes Panel (B-12) ===
  'studio.scopes.title': 'Video Scopes',
  'studio.scopes.subtitle': 'Análise de luminância e croma em tempo real',
  'studio.scopes.modeWaveformLuma': 'Waveform (Luma)',
  'studio.scopes.modeWaveformRgb': 'Waveform (RGB)',
  'studio.scopes.modeParade': 'RGB Parade',
  'studio.scopes.modeVectorscope': 'Vectorscope',
  'studio.scopes.modeHistogram': 'Histograma',
  'studio.scopes.modeQuad': 'Quad 2×2',
  'studio.scopes.skinToneLine': 'Linha de Pele',
  'studio.scopes.graticule': 'Grade',
  'studio.scopes.traceBrightness': 'Brilho do traço',
  'studio.scopes.live': 'Ao vivo',
  'studio.scopes.paused': 'Pausado',
  'studio.scopes.zebraTitle': 'Zebra (Superexposição)',
  'studio.scopes.zebraEnable': 'Ativar Zebra',
  'studio.scopes.zebraThreshold': 'Limiar Zebra ({percent}%)',
  'studio.scopes.noFrame': 'Aguardando quadro do viewport para análise',
  'studio.scopes.lumaLabel': 'Luma',
  'studio.scopes.redLabel': 'R',
  'studio.scopes.greenLabel': 'G',
  'studio.scopes.blueLabel': 'B',
  'studio.scopes.skinLineBadge': 'I-Line',

  // === Viewport Overlays (B-13 & B-14) ===
  'studio.overlays.toolbarLabel': 'Guias e Sobreposições do Viewport',
  'studio.overlays.rulers': 'Réguas',
  'studio.overlays.guides': 'Guias',
  'studio.overlays.addGuideH': '+ Guia H',
  'studio.overlays.addGuideV': '+ Guia V',
  'studio.overlays.clearGuides': 'Limpar guias ({count})',
  'studio.overlays.safeZones': 'Zonas Seguras',
  'studio.overlays.safeZoneNone': 'Sem máscara',
  'studio.overlays.titleSafe': 'Title Safe (80%)',
  'studio.overlays.actionSafe': 'Action Safe (90%)',
  'studio.overlays.socialOverlay': 'UI Social',
  'studio.overlays.socialNone': 'Nenhuma',
  'studio.overlays.socialReels': 'Reels',
  'studio.overlays.socialTikTok': 'TikTok',
  'studio.overlays.socialShorts': 'Shorts',
  'studio.overlays.socialDangerTop': 'Área superior da UI',
  'studio.overlays.socialDangerBottom': 'Legenda e botões ({platform})',
  'studio.overlays.socialDangerRight': 'Ações',
  'studio.overlays.zebraBadge': 'Zebra {percent}%',
  'studio.overlays.wipeOff': 'Sem Wipe',
  'studio.overlays.wipeVertical': 'Wipe Vertical',
  'studio.overlays.wipeHorizontal': 'Wipe Horizontal',
  'studio.overlays.wipeSplit50': 'Split 50/50',
  'studio.overlays.wipeSwap': 'Inverter lados',
  'studio.overlays.wipeOriginal': 'Original',
  'studio.overlays.wipeGraded': 'Tratado',
  'studio.overlays.wipeHandleAria': 'Divisor Antes/Depois em {percent}%',
  'studio.overlays.guideDragHint': 'Arraste das réguas para criar guias · Clique duplo na guia para remover',
} as const;

export type S3ColorScopesTranslationKey =
  keyof typeof S3_COLOR_SCOPES_TRANSLATIONS_PT_BR;

export const S3_COLOR_SCOPES_TRANSLATIONS_EN_US: Record<
  S3ColorScopesTranslationKey,
  string
> = {
  // === Color Grading Panel ===
  'studio.color.title': 'Color Grading Pro',
  'studio.color.subtitle': 'Primary correction, color wheels, 8-channel HSL, curves, .cube LUTs & Color Match',
  'studio.color.enabled': 'Active',
  'studio.color.bypassed': 'Bypassed',
  'studio.color.toggleBypass': 'Toggle color bypass',
  'studio.color.resetAll': 'Reset all',
  'studio.color.resetSection': 'Reset section',
  'studio.color.tabPrimary': 'Primary',
  'studio.color.tabWheels': 'Wheels',
  'studio.color.tabHsl': 'HSL',
  'studio.color.tabCurves': 'Curves',
  'studio.color.tabLut': 'LUT .cube',
  'studio.color.tabMatch': 'Color Match',

  // Primary Controls
  'studio.color.exposure': 'Exposure',
  'studio.color.contrast': 'Contrast',
  'studio.color.highlights': 'Highlights',
  'studio.color.shadows': 'Shadows',
  'studio.color.whites': 'Whites',
  'studio.color.blacks': 'Blacks',
  'studio.color.temperature': 'Temperature',
  'studio.color.tint': 'Tint',
  'studio.color.saturation': 'Saturation',
  'studio.color.vibrance': 'Vibrance',
  'studio.color.vignette': 'Vignette',

  // Color Wheels
  'studio.color.wheelLift': 'Lift (Shadows)',
  'studio.color.wheelGamma': 'Gamma (Midtones)',
  'studio.color.wheelGain': 'Gain (Highlights)',
  'studio.color.wheelOffset': 'Offset (Master)',
  'studio.color.wheelLuma': 'Luma',
  'studio.color.wheelReset': 'Reset {wheel} wheel',
  'studio.color.wheelHint': 'Drag the center handle to shift color · Double-click to reset',

  // HSL 8-Channel
  'studio.color.hslRed': 'Red',
  'studio.color.hslOrange': 'Orange',
  'studio.color.hslYellow': 'Yellow',
  'studio.color.hslGreen': 'Green',
  'studio.color.hslAqua': 'Aqua',
  'studio.color.hslBlue': 'Blue',
  'studio.color.hslPurple': 'Purple',
  'studio.color.hslMagenta': 'Magenta',
  'studio.color.hslHue': 'Hue',
  'studio.color.hslSaturation': 'Saturation',
  'studio.color.hslLuminance': 'Luminance',
  'studio.color.hslResetChannel': 'Reset {channel}',

  // Curves
  'studio.color.curveLuma': 'Luma',
  'studio.color.curveRed': 'Red',
  'studio.color.curveGreen': 'Green',
  'studio.color.curveBlue': 'Blue',
  'studio.color.curveHint': 'Click the curve to add a point · Double-click a point to remove',
  'studio.color.curvePointsCount': '{count} points',

  // LUT .cube
  'studio.color.lutSelectLabel': 'Installed 3D LUT',
  'studio.color.lutNone': 'No LUT selected',
  'studio.color.lutImport': 'Import .cube',
  'studio.color.lutImporting': 'Importing...',
  'studio.color.lutIntensity': 'Intensity',
  'studio.color.lutEnable': 'Apply LUT',
  'studio.color.lutSizeBadge': '{size}³ Grid',
  'studio.color.lutInvalid': 'Invalid .cube file: {reason}',
  'studio.color.lutEmptyLibrary': 'No .cube LUTs in library yet. Import a file to get started.',

  // Color Match I-04
  'studio.color.matchTitle': 'Cross-Camera Color Match (Lab)',
  'studio.color.matchSubtitle': 'Transfers color statistics in CIE Lab space between cameras or references',
  'studio.color.matchMethod': 'Method',
  'studio.color.matchMethodReinhard': 'Reinhard Lab (Mean/Std)',
  'studio.color.matchMethodMoment': 'Moment + Lab Histogram',
  'studio.color.matchStrength': 'Match strength',
  'studio.color.matchReferenceUpload': 'Load reference image',
  'studio.color.matchReferenceLabel': 'Reference: {name}',
  'studio.color.matchApply': 'Apply Color Match',
  'studio.color.matchApplying': 'Computing color match...',
  'studio.color.matchClear': 'Clear Match',
  'studio.color.matchStatsReady': 'Lab stats ready ({percent}% strength)',
  'studio.color.matchNoReference': 'Select a reference image to compute Color Match.',
  'studio.color.matchError': 'Color Match failed: {reason}',

  // === Video Scopes Panel (B-12) ===
  'studio.scopes.title': 'Video Scopes',
  'studio.scopes.subtitle': 'Real-time luminance and chroma analysis',
  'studio.scopes.modeWaveformLuma': 'Waveform (Luma)',
  'studio.scopes.modeWaveformRgb': 'Waveform (RGB)',
  'studio.scopes.modeParade': 'RGB Parade',
  'studio.scopes.modeVectorscope': 'Vectorscope',
  'studio.scopes.modeHistogram': 'Histogram',
  'studio.scopes.modeQuad': 'Quad 2×2',
  'studio.scopes.skinToneLine': 'Skin Tone Line',
  'studio.scopes.graticule': 'Graticule',
  'studio.scopes.traceBrightness': 'Trace brightness',
  'studio.scopes.live': 'Live',
  'studio.scopes.paused': 'Paused',
  'studio.scopes.zebraTitle': 'Zebra (Overexposure)',
  'studio.scopes.zebraEnable': 'Enable Zebra',
  'studio.scopes.zebraThreshold': 'Zebra Threshold ({percent}%)',
  'studio.scopes.noFrame': 'Waiting for viewport frame to analyze',
  'studio.scopes.lumaLabel': 'Luma',
  'studio.scopes.redLabel': 'R',
  'studio.scopes.greenLabel': 'G',
  'studio.scopes.blueLabel': 'B',
  'studio.scopes.skinLineBadge': 'I-Line',

  // === Viewport Overlays (B-13 & B-14) ===
  'studio.overlays.toolbarLabel': 'Viewport Guides & Overlays',
  'studio.overlays.rulers': 'Rulers',
  'studio.overlays.guides': 'Guides',
  'studio.overlays.addGuideH': '+ H Guide',
  'studio.overlays.addGuideV': '+ V Guide',
  'studio.overlays.clearGuides': 'Clear guides ({count})',
  'studio.overlays.safeZones': 'Safe Zones',
  'studio.overlays.safeZoneNone': 'No mask',
  'studio.overlays.titleSafe': 'Title Safe (80%)',
  'studio.overlays.actionSafe': 'Action Safe (90%)',
  'studio.overlays.socialOverlay': 'Social UI',
  'studio.overlays.socialNone': 'None',
  'studio.overlays.socialReels': 'Reels',
  'studio.overlays.socialTikTok': 'TikTok',
  'studio.overlays.socialShorts': 'Shorts',
  'studio.overlays.socialDangerTop': 'Top UI area',
  'studio.overlays.socialDangerBottom': 'Caption & controls ({platform})',
  'studio.overlays.socialDangerRight': 'Actions',
  'studio.overlays.zebraBadge': 'Zebra {percent}%',
  'studio.overlays.wipeOff': 'No Wipe',
  'studio.overlays.wipeVertical': 'Vertical Wipe',
  'studio.overlays.wipeHorizontal': 'Horizontal Wipe',
  'studio.overlays.wipeSplit50': '50/50 Split',
  'studio.overlays.wipeSwap': 'Swap sides',
  'studio.overlays.wipeOriginal': 'Original',
  'studio.overlays.wipeGraded': 'Graded',
  'studio.overlays.wipeHandleAria': 'Before/After wipe divider at {percent}%',
  'studio.overlays.guideDragHint': 'Drag from rulers to add guides · Double-click a guide to remove',
};

// Standard aliases for Phase B integration in `studioTranslations.ts`
export const S3_STUDIO_TRANSLATIONS_PT_BR = S3_COLOR_SCOPES_TRANSLATIONS_PT_BR;
export const S3_STUDIO_TRANSLATIONS_EN_US = S3_COLOR_SCOPES_TRANSLATIONS_EN_US;

export const S3_COLOR_SCOPES_TRANSLATIONS: Record<
  S3ColorScopesLanguage,
  Record<S3ColorScopesTranslationKey, string>
> = {
  'pt-BR': S3_COLOR_SCOPES_TRANSLATIONS_PT_BR,
  'en-US': S3_COLOR_SCOPES_TRANSLATIONS_EN_US,
};

export function tS3ColorScopes(
  lang: S3ColorScopesLanguage,
  key: S3ColorScopesTranslationKey,
  params?: Record<string, string | number>
): string {
  const dict =
    S3_COLOR_SCOPES_TRANSLATIONS[lang] ??
    S3_COLOR_SCOPES_TRANSLATIONS['pt-BR'];
  let template =
    dict[key] ?? S3_COLOR_SCOPES_TRANSLATIONS['en-US'][key] ?? String(key);
  if (params) {
    for (const [paramKey, value] of Object.entries(params)) {
      template = template.replace(
        new RegExp(`\\{${paramKey}\\}`, 'g'),
        String(value)
      );
    }
  }
  return template;
}
