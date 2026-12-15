/**
 * Bilingual i18n fragment (`pt-BR` / `en-US`) for IMAGEX Studio Sprint 2 (Workstream 2):
 * - WebGL2 Compositor (`RT-09`, `RT-10`, `RT-15`, Stacked Alpha)
 * - Web Audio Engine (`RT-11` Decoupled Audio, Clock Drift, Shift+S Scrub, Channel Strip, Master VU)
 * - Waveform LOD v2 (`RT-12`)
 * - Performance Profiles (Desktop Full-Power, Mobile Adaptive, `RT-17` HTTP LAN / PWA Quota Guard)
 * - StudioViewport (`B-20` Touch Gestures, J-K-L), AudioMixerPanel & PerformanceSettingsModal
 *
 * Conventions:
 * - 100% key parity between `S2_STUDIO_TRANSLATIONS_PT_BR` and `S2_STUDIO_TRANSLATIONS_EN_US`.
 * - 100% single-brace `{var}` interpolation (never double-brace syntax).
 */

export type S2StudioLanguage = 'pt-BR' | 'en-US';

export const S2_STUDIO_TRANSLATIONS_PT_BR = {
  // === Studio Viewport & Transport ===
  'studio.viewport.title': 'Visualização do Projeto',
  'studio.viewport.play': 'Reproduzir',
  'studio.viewport.pause': 'Pausar',
  'studio.viewport.stepBack': 'Voltar 1 quadro',
  'studio.viewport.stepForward': 'Avançar 1 quadro',
  'studio.viewport.resolutionLabel': 'Resolução',
  'studio.viewport.resolutionFull': '1/1 Completa',
  'studio.viewport.resolutionHalf': '1/2 Metade',
  'studio.viewport.resolutionQuarter': '1/4 Rápida',
  'studio.viewport.jklBadge': 'J-K-L {speed}x',
  'studio.viewport.jklStopped': 'J-K-L Parado',
  'studio.viewport.audioScrubOn': 'Scrub de Áudio ativo (Shift+S)',
  'studio.viewport.audioScrubOff': 'Scrub de Áudio inativo (Shift+S)',
  'studio.viewport.rendererWebgl2': 'WebGL2',
  'studio.viewport.rendererCanvas2d': 'Canvas2D (Fallback)',
  'studio.viewport.contextLostTitle': 'Contexto gráfico WebGL2 interrompido',
  'studio.viewport.contextLostBody': 'A GPU reiniciou ou perdeu contexto. Reconstruindo shaders e texturas automaticamente...',
  'studio.viewport.contextRestoredTitle': 'Contexto WebGL2 recuperado',
  'studio.viewport.contextRestoredBody': 'Shaders e texturas foram restaurados sem perda da timeline.',
  'studio.viewport.dismissBanner': 'Dispensar',
  'studio.viewport.mobileVramBadge': 'VRAM {usedMb}/{maxMb} MB',
  'studio.viewport.mobileVideosBadge': '{active}/{max} vídeos',
  'studio.viewport.zoomReset': 'Ajustar zoom ({percent}%)',
  'studio.viewport.touchHint': 'Arraste para scrub · Pinça para zoom · Toque para play/pause',
  'studio.viewport.scrubDelta': 'Scrub {delta}s',
  'studio.viewport.openPerformance': 'Desempenho',
  'studio.viewport.emptyCanvas': 'Nenhum quadro carregado no compositor',
  'studio.viewport.fpsBadge': '{fps} FPS',

  // === Audio Mixer Panel ===
  'studio.mixer.title': 'Mixer de Áudio',
  'studio.mixer.subtitle': 'Channel Strip por faixa e Master Bus em tempo real',
  'studio.mixer.masterBus': 'Master Bus',
  'studio.mixer.trackEmpty': 'Nenhuma faixa de áudio ativa na timeline.',
  'studio.mixer.gain': 'Ganho',
  'studio.mixer.pan': 'Pan',
  'studio.mixer.panCenter': 'C',
  'studio.mixer.panLeft': 'E {value}',
  'studio.mixer.panRight': 'D {value}',
  'studio.mixer.mute': 'Mudo',
  'studio.mixer.solo': 'Solo',
  'studio.mixer.muteShort': 'M',
  'studio.mixer.soloShort': 'S',
  'studio.mixer.peakLabel': 'Pico',
  'studio.mixer.rmsLabel': 'RMS',
  'studio.mixer.clipIndicator': 'CLIP ({threshold} dBFS)',
  'studio.mixer.clipOk': 'Sem clipping',
  'studio.mixer.resetClip': 'Limpar Clip',
  'studio.mixer.scrubToggle': 'Audio Scrub (Shift+S)',
  'studio.mixer.clockDrift': 'Drift {driftMs} ms',
  'studio.mixer.streamDecoupled': 'Áudio Desacoplado',
  'studio.mixer.doubleClickReset': 'Clique duplo para resetar 0,0 dB',
  'studio.mixer.leftChannel': 'L',
  'studio.mixer.rightChannel': 'R',

  // === Performance Settings Modal ===
  'studio.perf.modalTitle': 'Qualidade e Desempenho do Studio',
  'studio.perf.modalSubtitle': 'Ajuste o equilíbrio entre fidelidade visual e fluidez em tempo real',
  'studio.perf.close': 'Fechar',
  'studio.perf.resetRecommended': 'Restaurar Recomendado',
  'studio.perf.applyAndClose': 'Aplicar',
  'studio.perf.desktopFullPowerTitle': 'Desktop Full-Power (Sem Capamento)',
  'studio.perf.desktopFullPowerDesc': 'Todo o poder da CPU e GPU do computador está liberado. Escolha o perfil desejado livremente.',
  'studio.perf.mobileAdaptiveTitle': 'Adaptação Mobile Ativa ({platform})',
  'studio.perf.mobileAdaptiveDesc': 'Limites protetivos aplicados automaticamente neste dispositivo: até {maxVramMb} MB de VRAM e {maxVideos} vídeos simultâneos.',
  'studio.perf.platformDesktop': 'Desktop',
  'studio.perf.platformIosPwa': 'iOS Safari PWA',
  'studio.perf.platformAndroidPwa': 'Android PWA',

  // Profiles
  'studio.perf.profileSection': 'Perfil de Qualidade',
  'studio.perf.profile.ultra': 'Ultra',
  'studio.perf.profile.ultraDesc': 'Resolução 1/1, 60 FPS, proxies 1080p e todos os efeitos em tempo real.',
  'studio.perf.profile.high': 'Alto',
  'studio.perf.profile.highDesc': 'Resolução 1/1, 60 FPS e proxies 1080p com degradação suave no scrub.',
  'studio.perf.profile.balanced': 'Equilibrado',
  'studio.perf.profile.balancedDesc': 'Resolução 1/2, 60 FPS e proxies 720p para timelines longas.',
  'studio.perf.profile.performance': 'Desempenho',
  'studio.perf.profile.performanceDesc': 'Resolução 1/4, 30 FPS e proxies 540p priorizando resposta instantânea.',
  'studio.perf.profile.custom': 'Personalizado',
  'studio.perf.profile.customDesc': 'Configuração manual definida pelos controles individuais abaixo.',

  // Granular controls
  'studio.perf.previewSection': 'Preview e Playback',
  'studio.perf.previewResolution': 'Resolução do Preview',
  'studio.perf.targetFps': 'FPS Alvo',
  'studio.perf.fpsOption': '{fps} FPS',
  'studio.perf.proxyQuality': 'Qualidade de Proxy',
  'studio.perf.effectsSection': 'Recursos Visuais em Tempo Real',
  'studio.perf.toggleRealtimeEffects': 'Efeitos em tempo real (Shaders/LUTs)',
  'studio.perf.toggleShadowsGlow': 'Sombras, Glow e Contornos',
  'studio.perf.toggleScopes': 'Scopes de vídeo (Waveform/Vectorscope)',
  'studio.perf.toggleDynamicScrub': 'Degradação dinâmica ao arrastar (scrub)',
  'studio.perf.computeSection': 'IA e Cache em Disco',
  'studio.perf.aiThreads': 'Threads de IA local',
  'studio.perf.aiThreadsValue': '{count} threads',
  'studio.perf.diskCacheCap': 'Teto de Cache em Disco',
  'studio.perf.cache.10gb': '10 GB',
  'studio.perf.cache.25gb': '25 GB',
  'studio.perf.cache.50gb': '50 GB',
  'studio.perf.cache.unlimited': 'Ilimitado',

  // RT-17 Guard
  'studio.perf.securitySection': 'Contexto Seguro e Quota PWA',
  'studio.perf.secureContextOk': 'Contexto seguro (HTTPS / localhost) ativo',
  'studio.perf.httpLanWarningTitle': 'Acesso via HTTP LAN sem contexto seguro',
  'studio.perf.httpLanWarningDesc': 'Alguns recursos avançados do navegador ({apis}) ficam restritos fora de HTTPS/localhost. O modo de compatibilidade está ativo.',
  'studio.perf.quotaLabel': 'Uso de armazenamento local PWA',
  'studio.perf.quotaUsage': '{usedMb} MB de {quotaMb} MB ({percent}%)',
  'studio.perf.quotaUnavailable': 'Estimativa de quota indisponível neste navegador.',
  'studio.perf.quotaCritical': 'Espaço local quase cheio — limpe o cache de proxies ou reduza o teto de cache.',
  'studio.perf.quotaPersisted': 'Armazenamento persistente garantido',
  'studio.perf.quotaBestEffort': 'Armazenamento temporário (gerenciado pelo navegador)',
} as const;

export type S2StudioTranslationKey = keyof typeof S2_STUDIO_TRANSLATIONS_PT_BR;

export const S2_STUDIO_TRANSLATIONS_EN_US: Record<S2StudioTranslationKey, string> = {
  // === Studio Viewport & Transport ===
  'studio.viewport.title': 'Project Preview',
  'studio.viewport.play': 'Play',
  'studio.viewport.pause': 'Pause',
  'studio.viewport.stepBack': 'Step back 1 frame',
  'studio.viewport.stepForward': 'Step forward 1 frame',
  'studio.viewport.resolutionLabel': 'Resolution',
  'studio.viewport.resolutionFull': '1/1 Full',
  'studio.viewport.resolutionHalf': '1/2 Half',
  'studio.viewport.resolutionQuarter': '1/4 Fast',
  'studio.viewport.jklBadge': 'J-K-L {speed}x',
  'studio.viewport.jklStopped': 'J-K-L Stopped',
  'studio.viewport.audioScrubOn': 'Audio Scrub active (Shift+S)',
  'studio.viewport.audioScrubOff': 'Audio Scrub off (Shift+S)',
  'studio.viewport.rendererWebgl2': 'WebGL2',
  'studio.viewport.rendererCanvas2d': 'Canvas2D (Fallback)',
  'studio.viewport.contextLostTitle': 'WebGL2 graphics context lost',
  'studio.viewport.contextLostBody': 'The GPU reset or lost context. Rebuilding shaders and textures automatically...',
  'studio.viewport.contextRestoredTitle': 'WebGL2 context recovered',
  'studio.viewport.contextRestoredBody': 'Shaders and textures were restored with zero timeline loss.',
  'studio.viewport.dismissBanner': 'Dismiss',
  'studio.viewport.mobileVramBadge': 'VRAM {usedMb}/{maxMb} MB',
  'studio.viewport.mobileVideosBadge': '{active}/{max} videos',
  'studio.viewport.zoomReset': 'Fit zoom ({percent}%)',
  'studio.viewport.touchHint': 'Drag to scrub · Pinch to zoom · Tap to play/pause',
  'studio.viewport.scrubDelta': 'Scrub {delta}s',
  'studio.viewport.openPerformance': 'Performance',
  'studio.viewport.emptyCanvas': 'No frame loaded in compositor',
  'studio.viewport.fpsBadge': '{fps} FPS',

  // === Audio Mixer Panel ===
  'studio.mixer.title': 'Audio Mixer',
  'studio.mixer.subtitle': 'Per-track Channel Strip and real-time Master Bus',
  'studio.mixer.masterBus': 'Master Bus',
  'studio.mixer.trackEmpty': 'No active audio tracks on the timeline.',
  'studio.mixer.gain': 'Gain',
  'studio.mixer.pan': 'Pan',
  'studio.mixer.panCenter': 'C',
  'studio.mixer.panLeft': 'L {value}',
  'studio.mixer.panRight': 'R {value}',
  'studio.mixer.mute': 'Mute',
  'studio.mixer.solo': 'Solo',
  'studio.mixer.muteShort': 'M',
  'studio.mixer.soloShort': 'S',
  'studio.mixer.peakLabel': 'Peak',
  'studio.mixer.rmsLabel': 'RMS',
  'studio.mixer.clipIndicator': 'CLIP ({threshold} dBFS)',
  'studio.mixer.clipOk': 'No clipping',
  'studio.mixer.resetClip': 'Clear Clip',
  'studio.mixer.scrubToggle': 'Audio Scrub (Shift+S)',
  'studio.mixer.clockDrift': 'Drift {driftMs} ms',
  'studio.mixer.streamDecoupled': 'Decoupled Audio',
  'studio.mixer.doubleClickReset': 'Double-click to reset to 0.0 dB',
  'studio.mixer.leftChannel': 'L',
  'studio.mixer.rightChannel': 'R',

  // === Performance Settings Modal ===
  'studio.perf.modalTitle': 'Studio Quality & Performance',
  'studio.perf.modalSubtitle': 'Balance visual fidelity and real-time responsiveness',
  'studio.perf.close': 'Close',
  'studio.perf.resetRecommended': 'Reset Recommended',
  'studio.perf.applyAndClose': 'Apply',
  'studio.perf.desktopFullPowerTitle': 'Desktop Full-Power (Zero Throttling)',
  'studio.perf.desktopFullPowerDesc': 'Full desktop CPU and GPU headroom is unlocked. Choose any quality profile freely.',
  'studio.perf.mobileAdaptiveTitle': 'Mobile Adaptive Mode Active ({platform})',
  'studio.perf.mobileAdaptiveDesc': 'Protective guardrails applied on this device: up to {maxVramMb} MB VRAM and {maxVideos} active videos.',
  'studio.perf.platformDesktop': 'Desktop',
  'studio.perf.platformIosPwa': 'iOS Safari PWA',
  'studio.perf.platformAndroidPwa': 'Android PWA',

  // Profiles
  'studio.perf.profileSection': 'Quality Profile',
  'studio.perf.profile.ultra': 'Ultra',
  'studio.perf.profile.ultraDesc': '1/1 resolution, 60 FPS, 1080p proxies, and all real-time effects enabled.',
  'studio.perf.profile.high': 'High',
  'studio.perf.profile.highDesc': '1/1 resolution, 60 FPS, and 1080p proxies with smooth scrub degradation.',
  'studio.perf.profile.balanced': 'Balanced',
  'studio.perf.profile.balancedDesc': '1/2 resolution, 60 FPS, and 720p proxies for long multi-track timelines.',
  'studio.perf.profile.performance': 'Performance',
  'studio.perf.profile.performanceDesc': '1/4 resolution, 30 FPS, and 540p proxies prioritizing instant response.',
  'studio.perf.profile.custom': 'Custom',
  'studio.perf.profile.customDesc': 'Manual configuration customized via the individual controls below.',

  // Granular controls
  'studio.perf.previewSection': 'Preview & Playback',
  'studio.perf.previewResolution': 'Preview Resolution',
  'studio.perf.targetFps': 'Target FPS',
  'studio.perf.fpsOption': '{fps} FPS',
  'studio.perf.proxyQuality': 'Proxy Quality',
  'studio.perf.effectsSection': 'Real-Time Visual Features',
  'studio.perf.toggleRealtimeEffects': 'Real-time effects (Shaders/LUTs)',
  'studio.perf.toggleShadowsGlow': 'Shadows, Glow & Strokes',
  'studio.perf.toggleScopes': 'Video scopes (Waveform/Vectorscope)',
  'studio.perf.toggleDynamicScrub': 'Dynamic scrub degradation',
  'studio.perf.computeSection': 'Local AI & Disk Cache',
  'studio.perf.aiThreads': 'Local AI Threads',
  'studio.perf.aiThreadsValue': '{count} threads',
  'studio.perf.diskCacheCap': 'Disk Cache Cap',
  'studio.perf.cache.10gb': '10 GB',
  'studio.perf.cache.25gb': '25 GB',
  'studio.perf.cache.50gb': '50 GB',
  'studio.perf.cache.unlimited': 'Unlimited',

  // RT-17 Guard
  'studio.perf.securitySection': 'Secure Context & PWA Quota',
  'studio.perf.secureContextOk': 'Secure context (HTTPS / localhost) active',
  'studio.perf.httpLanWarningTitle': 'HTTP LAN access without secure context',
  'studio.perf.httpLanWarningDesc': 'Some browser capabilities ({apis}) are restricted outside HTTPS/localhost. Compatibility mode is active.',
  'studio.perf.quotaLabel': 'Local PWA storage usage',
  'studio.perf.quotaUsage': '{usedMb} MB of {quotaMb} MB ({percent}%)',
  'studio.perf.quotaUnavailable': 'Storage quota estimate unavailable in this browser.',
  'studio.perf.quotaCritical': 'Local storage is nearly full — clear proxy cache or lower the cache cap.',
  'studio.perf.quotaPersisted': 'Persistent storage granted',
  'studio.perf.quotaBestEffort': 'Best-effort storage (managed by browser)',
};

export const S2_STUDIO_TRANSLATIONS: Record<
  S2StudioLanguage,
  Record<S2StudioTranslationKey, string>
> = {
  'pt-BR': S2_STUDIO_TRANSLATIONS_PT_BR,
  'en-US': S2_STUDIO_TRANSLATIONS_EN_US,
};

export function tS2Studio(
  lang: S2StudioLanguage,
  key: S2StudioTranslationKey,
  params?: Record<string, string | number>
): string {
  const dict = S2_STUDIO_TRANSLATIONS[lang] ?? S2_STUDIO_TRANSLATIONS['pt-BR'];
  let template = dict[key] ?? S2_STUDIO_TRANSLATIONS['en-US'][key] ?? String(key);
  if (params) {
    for (const [paramKey, value] of Object.entries(params)) {
      template = template.replace(new RegExp(`\\{${paramKey}\\}`, 'g'), String(value));
    }
  }
  return template;
}
