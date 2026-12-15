/**
 * Bilingual i18n fragment (`pt-BR` / `en-US`) for IMAGEX Studio Sprint 1 (Workstream 3):
 * - Media Bin (`F17a`), Proxy Manager Visual & Resumable Chunked Upload
 * - Codec & Encoder Install Center (Section 44) & Just-in-Time Assistant Cards
 *
 * Conventions:
 * - 100% key parity between `S1_STUDIO_TRANSLATIONS_PT_BR` and `S1_STUDIO_TRANSLATIONS_EN_US`.
 * - 100% single-brace `{var}` interpolation (never double-brace syntax).
 */

export const S1_STUDIO_TRANSLATIONS_PT_BR = {
  // === Codec Install Center (Seção 44) ===
  'studio.codecs.tabTitle': 'Codecs e Aceleração',
  'studio.codecs.subtitle': 'Detecção automática de hardware, motor FFmpeg e compatibilidade de formatos',
  'studio.codecs.refreshButton': 'Re-testar agora',
  'studio.codecs.refreshing': 'Verificando codecs e GPU...',
  'studio.codecs.probedCached': 'Cache validado ({time})',
  'studio.codecs.probedLive': 'Verificado agora ({time})',
  'studio.codecs.offlineFallback': 'Servidor offline — exibindo apenas capacidades locais do navegador.',
  'studio.codecs.close': 'Fechar',
  'studio.codecs.openCenter': 'Abrir Central de Codecs',

  // Status badges
  'studio.codecs.status.active': 'Ativo',
  'studio.codecs.status.installed': 'Instalado',
  'studio.codecs.status.available': 'Disponível para instalar',
  'studio.codecs.status.installing': 'Instalando...',
  'studio.codecs.status.cpuFallback': 'Usando processador (CPU)',
  'studio.codecs.status.proxyAuto': 'Proxy Automático H.264',
  'studio.codecs.status.driverWarning': 'Driver requer atualização',
  'studio.codecs.status.unavailable': 'Indisponível',
  'studio.codecs.status.native': 'Nativo',
  'studio.codecs.status.proxyRequired': 'Requer Proxy',

  // Health strip
  'studio.codecs.health.ffmpeg': 'Motor FFmpeg',
  'studio.codecs.health.gpu': 'Aceleração GPU',
  'studio.codecs.health.formats': 'iPhone & YouTube',
  'studio.codecs.health.browser': 'Preview & WebGL2',
  'studio.codecs.health.webglSize': 'WebGL2 até {size}px',
  'studio.codecs.health.webglUnavailable': 'WebGL2 indisponível',

  // Device classes
  'studio.codecs.device.desktop': 'Desktop Full-Power',
  'studio.codecs.device.ios_safari_pwa': 'iPhone / iOS Safari PWA',
  'studio.codecs.device.android_pwa': 'Android PWA',
  'studio.codecs.section.serverPc': 'No Servidor (PC Desktop)',
  'studio.codecs.section.thisDevice': 'Neste Dispositivo ({device})',

  // FFmpeg section
  'studio.codecs.ffmpeg.title': 'Motor de Vídeo FFmpeg',
  'studio.codecs.ffmpeg.essentialsLabel': 'Essentials {version} (Integrado)',
  'studio.codecs.ffmpeg.fullLabel': 'FFmpeg Completo {version}',
  'studio.codecs.ffmpeg.fullDescription': 'Desbloqueia mudança de voz profissional (Rubber Band) e decoders/filtros extras sem usar terminal.',
  'studio.codecs.ffmpeg.sha256Badge': 'Verificado por SHA-256',
  'studio.codecs.ffmpeg.installOneClick': 'Instalar agora ({sizeMb} MB)',
  'studio.codecs.ffmpeg.rollbackButton': 'Voltar para Essentials',
  'studio.codecs.ffmpeg.rollingBack': 'Revertendo para Essentials...',
  'studio.codecs.ffmpeg.uninstallButton': 'Remover pacote',
  'studio.codecs.ffmpeg.activeJobsSafe': 'Exportações em andamento continuarão sem interrupção.',
  'studio.codecs.ffmpeg.rubberbandReady': 'Filtro Rubber Band (pitch/formante) ativo',
  'studio.codecs.ffmpeg.rubberbandFallback': 'Rubber Band ausente — usando motor padrão de áudio',
  'studio.codecs.ffmpeg.rollbackSuccess': 'Motor revertido para FFmpeg Essentials com segurança.',
  'studio.codecs.ffmpeg.installError': 'Não foi possível instalar o pacote: {reason}',
  'studio.codecs.ffmpeg.rollbackError': 'Falha ao reverter o motor FFmpeg: {reason}',

  // GPU Hardware Encoders
  'studio.codecs.gpu.title': 'Aceleração por Placa de Vídeo (GPU)',
  'studio.codecs.gpu.subtitle': 'Encoders testados com frame real (AMF, NVENC e Quick Sync)',
  'studio.codecs.gpu.noneDetected': 'Nenhum encoder de hardware ativo — exportações usarão CPU (libx264/libx265).',
  'studio.codecs.gpu.encoder8bit': '8-bit SDR',
  'studio.codecs.gpu.encoder10bit': '10-bit HDR',
  'studio.codecs.gpu.driverWarning': 'Sua placa {gpuName} não respondeu ao encoder {encoder}. Atualize o driver ou continue exportando pelo processador.',
  'studio.codecs.gpu.openOfficialDriver': 'Abrir site oficial de drivers ({vendor})',
  'studio.codecs.gpu.vendorAmd': 'AMD AMF',
  'studio.codecs.gpu.vendorNvidia': 'NVIDIA NVENC',
  'studio.codecs.gpu.vendorIntel': 'Intel QSV',

  // iPhone & YouTube compatibility
  'studio.codecs.compat.title': 'Compatibilidade iPhone & YouTube',
  'studio.codecs.compat.iphoneTitle': 'iPhone / iOS (HEIC, HEVC, HDR HLG, VFR)',
  'studio.codecs.compat.iphoneDesc': 'Converte EXIF/Display P3 para sRGB, normaliza VFR e ativa proxy H.264 quando o navegador não decodifica HEVC.',
  'studio.codecs.compat.youtubeTitle': 'YouTube & Web (VP9, AV1, MKV, Opus)',
  'studio.codecs.compat.youtubeDesc': 'Suporte completo a VP9/AV1 no servidor e conversão automática de containers MKV/Opus para preview fluido.',
  'studio.codecs.images.title': 'Fotos HEIC, AVIF e ProRAW',
  'studio.codecs.images.nativeReady': 'Suporte nativo ativo (EXIF + sRGB + Alpha)',
  'studio.codecs.images.ffmpegFallback': 'Modo automático via FFmpeg ativo',

  // Browser Layer-2 Probe
  'studio.codecs.browser.title': 'Decodificação neste Dispositivo',
  'studio.codecs.browser.subtitle': 'Sonda Camada 2 via MediaCapabilities API + WebGL2',
  'studio.codecs.browser.smooth': 'Fluido',
  'studio.codecs.browser.hwEfficient': 'Eficiente (HW)',
  'studio.codecs.browser.hdrSupport': 'HDR HLG: {hlg} · PQ: {pq}',
  'studio.codecs.browser.yes': 'Sim',
  'studio.codecs.browser.no': 'Não',
  'studio.codecs.browser.winStoreHint': 'Seu Windows não possui a extensão nativa para {codec}. O Studio já garante edição fluida via Proxy Automático H.264.',
  'studio.codecs.browser.openStoreOptional': 'Abrir Microsoft Store (Opcional)',

  // Just-in-Time (JIT) Assistant Cards
  'studio.codecs.jit.missingTitle': 'Recurso opcional: {componentName}',
  'studio.codecs.jit.rubberbandPrompt': 'Detectamos que o pacote FFmpeg Completo não está instalado. Deseja instalar em 1 clique ou continuar no modo automático?',
  'studio.codecs.jit.proxyPrompt': 'O arquivo {filename} usa {format} ({reason}). Ativamos o Proxy Automático H.264 para edição fluida — sua exportação final usará o original.',
  'studio.codecs.jit.hwPrompt': 'A aceleração GPU ({vendor}) não respondeu. Você pode exportar pelo processador agora mesmo ou atualizar o driver.',
  'studio.codecs.jit.continueAuto': 'Continuar no modo automático',
  'studio.codecs.jit.generateProxyNow': 'Gerar Proxy agora',
  'studio.codecs.jit.dontAskAgain': 'Não perguntar novamente para este recurso',
  'studio.codecs.jit.mandatoryProxyToast': 'Proxy automático H.264 ativado para {filename} ({reason}). A exportação usará o arquivo original.',

  // Install SSE progress
  'studio.codecs.progress.downloading': 'Baixando pacote ({percent}%)...',
  'studio.codecs.progress.verifying': 'Verificando integridade SHA-256...',
  'studio.codecs.progress.extracting': 'Extraindo e validando binários...',
  'studio.codecs.progress.probing': 'Executando smoke test dos filtros...',
  'studio.codecs.progress.activating': 'Ativando novo runtime sem interromper jobs...',
  'studio.codecs.progress.done': 'Pacote {componentName} ativado com sucesso!',

  // === Media Bin F17a ===
  'studio.mediabin.title': 'Media Bin',
  'studio.mediabin.subtitle': '{count} mídia(s) no projeto',
  'studio.mediabin.searchPlaceholder': 'Buscar por nome, codec ou tag...',
  'studio.mediabin.clearSearch': 'Limpar busca',
  'studio.mediabin.refresh': 'Atualizar mídias',
  'studio.mediabin.viewGrid': 'Grade',
  'studio.mediabin.viewList': 'Lista',
  'studio.mediabin.sortRecent': 'Mais recentes',
  'studio.mediabin.sortName': 'Nome (A–Z)',
  'studio.mediabin.sortDuration': 'Duração',
  'studio.mediabin.sortSize': 'Tamanho',

  // Folders
  'studio.mediabin.folders.title': 'Pastas Virtuais',
  'studio.mediabin.folders.all': 'Todas as pastas',
  'studio.mediabin.folders.unfiled': 'Sem pasta',
  'studio.mediabin.folders.new': 'Nova pasta',
  'studio.mediabin.folders.newPlaceholder': 'Nome da pasta...',
  'studio.mediabin.folders.create': 'Criar',
  'studio.mediabin.folders.cancel': 'Cancelar',
  'studio.mediabin.folders.moveTo': 'Mover para pasta',
  'studio.mediabin.folders.noPhysicalMove': 'Organização virtual — seus arquivos originais não são movidos no disco.',

  // Tags & color labels
  'studio.mediabin.tags.title': 'Tags e Cores',
  'studio.mediabin.tags.all': 'Todas as tags',
  'studio.mediabin.tags.addPlaceholder': 'Nova tag...',
  'studio.mediabin.tags.add': 'Adicionar',
  'studio.mediabin.color.none': 'Sem cor',
  'studio.mediabin.color.red': 'Vermelho',
  'studio.mediabin.color.orange': 'Laranja',
  'studio.mediabin.color.yellow': 'Amarelo',
  'studio.mediabin.color.green': 'Verde',
  'studio.mediabin.color.cyan': 'Ciano',
  'studio.mediabin.color.blue': 'Azul',
  'studio.mediabin.color.purple': 'Roxo',

  // Smart Folders
  'studio.mediabin.smart.title': 'Smart Folders',
  'studio.mediabin.smart.all': 'Tudo',
  'studio.mediabin.smart.video': 'Vídeos',
  'studio.mediabin.smart.image': 'Fotos',
  'studio.mediabin.smart.audio': 'Áudios',
  'studio.mediabin.smart.hdr_vfr': 'HDR / VFR',
  'studio.mediabin.smart.alpha': 'Canal Alpha',
  'studio.mediabin.smart.duplicates': 'Duplicatas',

  // Upload Dropzone (Resumable Chunked)
  'studio.mediabin.upload.dropTitle': 'Arraste vídeos, fotos ou áudios aqui',
  'studio.mediabin.upload.dropSubtitle': 'Upload resumível em chunks — retoma automaticamente se a rede oscilar',
  'studio.mediabin.upload.selectFiles': 'Selecionar arquivos',
  'studio.mediabin.upload.initializing': 'Preparando envio...',
  'studio.mediabin.upload.uploading': 'Enviando {percent}% ({chunk}/{total} partes)',
  'studio.mediabin.upload.retrying': 'Conexão instável — retomando parte {chunk} (tentativa {attempt})...',
  'studio.mediabin.upload.completing': 'Finalizando e analisando metadados...',
  'studio.mediabin.upload.completed': 'Envio concluído',
  'studio.mediabin.upload.failed': 'Falha no envio: {reason}',
  'studio.mediabin.upload.aborted': 'Envio cancelado',
  'studio.mediabin.upload.cancel': 'Cancelar',
  'studio.mediabin.upload.retry': 'Retomar',
  'studio.mediabin.upload.clearDone': 'Limpar concluídos',

  // Asset Cards & Badges
  'studio.mediabin.emptyTitle': 'Nenhuma mídia encontrada',
  'studio.mediabin.emptyDesc': 'Importe arquivos acima ou ajuste os filtros do Media Bin.',
  'studio.mediabin.loading': 'Carregando mídias do projeto...',
  'studio.mediabin.errorLoad': 'Não foi possível carregar o Media Bin: {reason}',
  'studio.mediabin.usage.badge': 'Usado {count}x',
  'studio.mediabin.usage.unused': 'Não usado',
  'studio.mediabin.badge.mandatoryProxy': 'Mandatory Proxy Lock',
  'studio.mediabin.badge.mandatoryProxyHint': '10-bit 4:2:2 ou formato não decodificável no navegador — preview fixado em proxy H.264.',
  'studio.mediabin.badge.stackedAlpha': 'Stacked Alpha',
  'studio.mediabin.badge.stackedAlphaHint': 'Vídeo com canal Alpha empilhado (RGB + Alpha) para 60fps no Desktop e iOS.',
  'studio.mediabin.badge.hdr': 'HDR',
  'studio.mediabin.badge.vfr': 'VFR',
  'studio.mediabin.action.addToTimeline': 'Adicionar à timeline',
  'studio.mediabin.action.favorite': 'Favoritar',
  'studio.mediabin.action.select': 'Selecionar mídia',
  'studio.mediabin.selectedCount': '{count} selecionada(s)',
  'studio.mediabin.clearSelection': 'Limpar seleção',

  // Duplicates view
  'studio.mediabin.duplicates.title': 'Detecção de Duplicatas',
  'studio.mediabin.duplicates.found': '{count} grupo(s) duplicado(s) encontrado(s)',
  'studio.mediabin.duplicates.none': 'Nenhuma mídia duplicada encontrada neste projeto.',
  'studio.mediabin.duplicates.exact': 'Exata (SHA-256)',
  'studio.mediabin.duplicates.perceptual': 'Visualmente similar (dHash)',
  'studio.mediabin.duplicates.scan': 'Verificar duplicatas',
  'studio.mediabin.duplicates.scanning': 'Analisando duplicatas...',
  'studio.mediabin.duplicates.safeNote': 'Consolidar duplicatas atualiza apenas referências na timeline sem apagar arquivos originais.',

  // Proxy Manager Visual
  'studio.proxy.title': 'Proxy Manager Visual',
  'studio.proxy.tier.original': 'Original',
  'studio.proxy.tier.1080p': '1080p',
  'studio.proxy.tier.720p': '720p',
  'studio.proxy.tier.540p': '540p',
  'studio.proxy.activePreview': 'Preview ativo',
  'studio.proxy.exportAlwaysOriginal': 'A exportação final sempre usa o arquivo original em qualidade máxima.',
  'studio.proxy.generateSingle': 'Gerar proxy {tier}',
  'studio.proxy.generating': 'Gerando...',
  'studio.proxy.ready': 'Proxy {tier} pronto',
  'studio.proxy.missing': 'Sem proxy {tier}',
  'studio.proxy.batch.selected': 'Gerar proxies ({count} selecionados)',
  'studio.proxy.batch.missing': 'Gerar proxies pendentes ({count})',
  'studio.proxy.batch.running': 'Gerando proxies ({done}/{total})...',
  'studio.proxy.batch.done': '{done} proxy(ies) enviado(s) para geração.',
  'studio.proxy.batch.error': 'Erro ao gerar proxy: {reason}',
  'studio.proxy.diskGuardError': 'Espaço livre insuficiente (mínimo {gb} GB).',
} as const;

export type S1StudioTranslationKey = keyof typeof S1_STUDIO_TRANSLATIONS_PT_BR;

export const S1_STUDIO_TRANSLATIONS_EN_US: Record<S1StudioTranslationKey, string> = {
  // === Codec Install Center (Section 44) ===
  'studio.codecs.tabTitle': 'Codecs & Acceleration',
  'studio.codecs.subtitle': 'Automatic hardware probing, FFmpeg engine, and format compatibility',
  'studio.codecs.refreshButton': 'Re-test now',
  'studio.codecs.refreshing': 'Checking codecs and GPU...',
  'studio.codecs.probedCached': 'Cached check ({time})',
  'studio.codecs.probedLive': 'Checked just now ({time})',
  'studio.codecs.offlineFallback': 'Server offline — showing local browser capabilities only.',
  'studio.codecs.close': 'Close',
  'studio.codecs.openCenter': 'Open Codec Center',

  // Status badges
  'studio.codecs.status.active': 'Active',
  'studio.codecs.status.installed': 'Installed',
  'studio.codecs.status.available': 'Available to install',
  'studio.codecs.status.installing': 'Installing...',
  'studio.codecs.status.cpuFallback': 'Using processor (CPU)',
  'studio.codecs.status.proxyAuto': 'Automatic H.264 Proxy',
  'studio.codecs.status.driverWarning': 'Driver update needed',
  'studio.codecs.status.unavailable': 'Unavailable',
  'studio.codecs.status.native': 'Native',
  'studio.codecs.status.proxyRequired': 'Proxy Required',

  // Health strip
  'studio.codecs.health.ffmpeg': 'FFmpeg Engine',
  'studio.codecs.health.gpu': 'GPU Acceleration',
  'studio.codecs.health.formats': 'iPhone & YouTube',
  'studio.codecs.health.browser': 'Preview & WebGL2',
  'studio.codecs.health.webglSize': 'WebGL2 up to {size}px',
  'studio.codecs.health.webglUnavailable': 'WebGL2 unavailable',

  // Device classes
  'studio.codecs.device.desktop': 'Desktop Full-Power',
  'studio.codecs.device.ios_safari_pwa': 'iPhone / iOS Safari PWA',
  'studio.codecs.device.android_pwa': 'Android PWA',
  'studio.codecs.section.serverPc': 'On Server (Desktop PC)',
  'studio.codecs.section.thisDevice': 'On This Device ({device})',

  // FFmpeg section
  'studio.codecs.ffmpeg.title': 'FFmpeg Video Engine',
  'studio.codecs.ffmpeg.essentialsLabel': 'Essentials {version} (Built-in)',
  'studio.codecs.ffmpeg.fullLabel': 'FFmpeg Full {version}',
  'studio.codecs.ffmpeg.fullDescription': 'Unlocks professional pitch/voice shifting (Rubber Band) and extra decoders/filters with no terminal.',
  'studio.codecs.ffmpeg.sha256Badge': 'SHA-256 Verified',
  'studio.codecs.ffmpeg.installOneClick': 'Install now ({sizeMb} MB)',
  'studio.codecs.ffmpeg.rollbackButton': 'Switch back to Essentials',
  'studio.codecs.ffmpeg.rollingBack': 'Switching back to Essentials...',
  'studio.codecs.ffmpeg.uninstallButton': 'Remove package',
  'studio.codecs.ffmpeg.activeJobsSafe': 'Running exports will continue without interruption.',
  'studio.codecs.ffmpeg.rubberbandReady': 'Rubber Band filter (pitch/formant) active',
  'studio.codecs.ffmpeg.rubberbandFallback': 'Rubber Band absent — using default audio engine',
  'studio.codecs.ffmpeg.rollbackSuccess': 'Engine safely switched back to FFmpeg Essentials.',
  'studio.codecs.ffmpeg.installError': 'Could not install package: {reason}',
  'studio.codecs.ffmpeg.rollbackError': 'Failed to roll back FFmpeg engine: {reason}',

  // GPU Hardware Encoders
  'studio.codecs.gpu.title': 'GPU Hardware Acceleration',
  'studio.codecs.gpu.subtitle': 'Real single-frame smoke-tested encoders (AMF, NVENC, and Quick Sync)',
  'studio.codecs.gpu.noneDetected': 'No active hardware encoder — exports will run on CPU (libx264/libx265).',
  'studio.codecs.gpu.encoder8bit': '8-bit SDR',
  'studio.codecs.gpu.encoder10bit': '10-bit HDR',
  'studio.codecs.gpu.driverWarning': 'Your {gpuName} GPU did not respond to the {encoder} encoder. Update the driver or continue exporting on CPU.',
  'studio.codecs.gpu.openOfficialDriver': 'Open official driver page ({vendor})',
  'studio.codecs.gpu.vendorAmd': 'AMD AMF',
  'studio.codecs.gpu.vendorNvidia': 'NVIDIA NVENC',
  'studio.codecs.gpu.vendorIntel': 'Intel QSV',

  // iPhone & YouTube compatibility
  'studio.codecs.compat.title': 'iPhone & YouTube Compatibility',
  'studio.codecs.compat.iphoneTitle': 'iPhone / iOS (HEIC, HEVC, HDR HLG, VFR)',
  'studio.codecs.compat.iphoneDesc': 'Converts EXIF/Display P3 to sRGB, normalizes VFR, and enables H.264 proxy when the browser cannot decode HEVC.',
  'studio.codecs.compat.youtubeTitle': 'YouTube & Web (VP9, AV1, MKV, Opus)',
  'studio.codecs.compat.youtubeDesc': 'Full server-side VP9/AV1 support with automatic MKV/Opus conversion for smooth preview.',
  'studio.codecs.images.title': 'HEIC, AVIF & ProRAW Photos',
  'studio.codecs.images.nativeReady': 'Native support active (EXIF + sRGB + Alpha)',
  'studio.codecs.images.ffmpegFallback': 'Automatic FFmpeg mode active',

  // Browser Layer-2 Probe
  'studio.codecs.browser.title': 'Decoding on This Device',
  'studio.codecs.browser.subtitle': 'Layer-2 probe via MediaCapabilities API + WebGL2',
  'studio.codecs.browser.smooth': 'Smooth',
  'studio.codecs.browser.hwEfficient': 'Power Efficient (HW)',
  'studio.codecs.browser.hdrSupport': 'HDR HLG: {hlg} · PQ: {pq}',
  'studio.codecs.browser.yes': 'Yes',
  'studio.codecs.browser.no': 'No',
  'studio.codecs.browser.winStoreHint': 'Windows is missing the native {codec} extension. Studio already ensures smooth editing via Automatic H.264 Proxy.',
  'studio.codecs.browser.openStoreOptional': 'Open Microsoft Store (Optional)',

  // Just-in-Time (JIT) Assistant Cards
  'studio.codecs.jit.missingTitle': 'Optional component: {componentName}',
  'studio.codecs.jit.rubberbandPrompt': 'The FFmpeg Full package is not installed yet. Install in 1 click or continue in automatic mode?',
  'studio.codecs.jit.proxyPrompt': '{filename} uses {format} ({reason}). Automatic H.264 Proxy is enabled for smooth editing — final export uses the original file.',
  'studio.codecs.jit.hwPrompt': 'GPU acceleration ({vendor}) did not respond. You can export on CPU right now or update the driver.',
  'studio.codecs.jit.continueAuto': 'Continue in automatic mode',
  'studio.codecs.jit.generateProxyNow': 'Generate Proxy now',
  'studio.codecs.jit.dontAskAgain': "Don't ask again for this feature",
  'studio.codecs.jit.mandatoryProxyToast': 'Automatic H.264 proxy enabled for {filename} ({reason}). Export will use the original file.',

  // Install SSE progress
  'studio.codecs.progress.downloading': 'Downloading package ({percent}%)...',
  'studio.codecs.progress.verifying': 'Verifying SHA-256 integrity...',
  'studio.codecs.progress.extracting': 'Extracting and validating binaries...',
  'studio.codecs.progress.probing': 'Running filter smoke tests...',
  'studio.codecs.progress.activating': 'Activating new runtime without interrupting jobs...',
  'studio.codecs.progress.done': '{componentName} activated successfully!',

  // === Media Bin F17a ===
  'studio.mediabin.title': 'Media Bin',
  'studio.mediabin.subtitle': '{count} media item(s) in project',
  'studio.mediabin.searchPlaceholder': 'Search by name, codec, or tag...',
  'studio.mediabin.clearSearch': 'Clear search',
  'studio.mediabin.refresh': 'Refresh media',
  'studio.mediabin.viewGrid': 'Grid',
  'studio.mediabin.viewList': 'List',
  'studio.mediabin.sortRecent': 'Most recent',
  'studio.mediabin.sortName': 'Name (A–Z)',
  'studio.mediabin.sortDuration': 'Duration',
  'studio.mediabin.sortSize': 'Size',

  // Folders
  'studio.mediabin.folders.title': 'Virtual Folders',
  'studio.mediabin.folders.all': 'All folders',
  'studio.mediabin.folders.unfiled': 'Unfiled',
  'studio.mediabin.folders.new': 'New folder',
  'studio.mediabin.folders.newPlaceholder': 'Folder name...',
  'studio.mediabin.folders.create': 'Create',
  'studio.mediabin.folders.cancel': 'Cancel',
  'studio.mediabin.folders.moveTo': 'Move to folder',
  'studio.mediabin.folders.noPhysicalMove': 'Virtual organization — your original files are never moved on disk.',

  // Tags & color labels
  'studio.mediabin.tags.title': 'Tags & Colors',
  'studio.mediabin.tags.all': 'All tags',
  'studio.mediabin.tags.addPlaceholder': 'New tag...',
  'studio.mediabin.tags.add': 'Add',
  'studio.mediabin.color.none': 'No color',
  'studio.mediabin.color.red': 'Red',
  'studio.mediabin.color.orange': 'Orange',
  'studio.mediabin.color.yellow': 'Yellow',
  'studio.mediabin.color.green': 'Green',
  'studio.mediabin.color.cyan': 'Cyan',
  'studio.mediabin.color.blue': 'Blue',
  'studio.mediabin.color.purple': 'Purple',

  // Smart Folders
  'studio.mediabin.smart.title': 'Smart Folders',
  'studio.mediabin.smart.all': 'All Media',
  'studio.mediabin.smart.video': 'Videos',
  'studio.mediabin.smart.image': 'Photos',
  'studio.mediabin.smart.audio': 'Audio',
  'studio.mediabin.smart.hdr_vfr': 'HDR / VFR',
  'studio.mediabin.smart.alpha': 'Alpha Channel',
  'studio.mediabin.smart.duplicates': 'Duplicates',

  // Upload Dropzone (Resumable Chunked)
  'studio.mediabin.upload.dropTitle': 'Drop videos, photos, or audio here',
  'studio.mediabin.upload.dropSubtitle': 'Resumable chunked upload — resumes automatically after network drops',
  'studio.mediabin.upload.selectFiles': 'Select files',
  'studio.mediabin.upload.initializing': 'Preparing upload...',
  'studio.mediabin.upload.uploading': 'Uploading {percent}% ({chunk}/{total} chunks)',
  'studio.mediabin.upload.retrying': 'Unstable connection — resuming chunk {chunk} (attempt {attempt})...',
  'studio.mediabin.upload.completing': 'Finalizing and probing metadata...',
  'studio.mediabin.upload.completed': 'Upload complete',
  'studio.mediabin.upload.failed': 'Upload failed: {reason}',
  'studio.mediabin.upload.aborted': 'Upload cancelled',
  'studio.mediabin.upload.cancel': 'Cancel',
  'studio.mediabin.upload.retry': 'Resume',
  'studio.mediabin.upload.clearDone': 'Clear finished',

  // Asset Cards & Badges
  'studio.mediabin.emptyTitle': 'No media found',
  'studio.mediabin.emptyDesc': 'Import files above or adjust your Media Bin filters.',
  'studio.mediabin.loading': 'Loading project media...',
  'studio.mediabin.errorLoad': 'Could not load Media Bin: {reason}',
  'studio.mediabin.usage.badge': 'Used {count}x',
  'studio.mediabin.usage.unused': 'Unused',
  'studio.mediabin.badge.mandatoryProxy': 'Mandatory Proxy Lock',
  'studio.mediabin.badge.mandatoryProxyHint': '10-bit 4:2:2 or non-browser-decodable format — preview locked to H.264 proxy.',
  'studio.mediabin.badge.stackedAlpha': 'Stacked Alpha',
  'studio.mediabin.badge.stackedAlphaHint': 'Stacked alpha video (RGB + Alpha) for 60fps playback on Desktop and iOS.',
  'studio.mediabin.badge.hdr': 'HDR',
  'studio.mediabin.badge.vfr': 'VFR',
  'studio.mediabin.action.addToTimeline': 'Add to timeline',
  'studio.mediabin.action.favorite': 'Favorite',
  'studio.mediabin.action.select': 'Select media',
  'studio.mediabin.selectedCount': '{count} selected',
  'studio.mediabin.clearSelection': 'Clear selection',

  // Duplicates view
  'studio.mediabin.duplicates.title': 'Duplicate Detection',
  'studio.mediabin.duplicates.found': '{count} duplicate group(s) found',
  'studio.mediabin.duplicates.none': 'No duplicate media found in this project.',
  'studio.mediabin.duplicates.exact': 'Exact (SHA-256)',
  'studio.mediabin.duplicates.perceptual': 'Visually similar (dHash)',
  'studio.mediabin.duplicates.scan': 'Scan duplicates',
  'studio.mediabin.duplicates.scanning': 'Scanning duplicates...',
  'studio.mediabin.duplicates.safeNote': 'Consolidating duplicates updates timeline references only without deleting original files.',

  // Proxy Manager Visual
  'studio.proxy.title': 'Visual Proxy Manager',
  'studio.proxy.tier.original': 'Original',
  'studio.proxy.tier.1080p': '1080p',
  'studio.proxy.tier.720p': '720p',
  'studio.proxy.tier.540p': '540p',
  'studio.proxy.activePreview': 'Active preview',
  'studio.proxy.exportAlwaysOriginal': 'Final export always uses the original file at full quality.',
  'studio.proxy.generateSingle': 'Generate {tier} proxy',
  'studio.proxy.generating': 'Generating...',
  'studio.proxy.ready': '{tier} proxy ready',
  'studio.proxy.missing': 'No {tier} proxy',
  'studio.proxy.batch.selected': 'Generate proxies ({count} selected)',
  'studio.proxy.batch.missing': 'Generate missing proxies ({count})',
  'studio.proxy.batch.running': 'Generating proxies ({done}/{total})...',
  'studio.proxy.batch.done': '{done} proxy job(s) queued.',
  'studio.proxy.batch.error': 'Failed to generate proxy: {reason}',
  'studio.proxy.diskGuardError': 'Insufficient free space (minimum {gb} GB).',
};

export type S1StudioLang = 'pt-BR' | 'en-US' | 'pt' | 'en';

export function resolveS1StudioDictionary(
  lang: S1StudioLang | string = 'pt-BR',
): Record<S1StudioTranslationKey, string> {
  const normalized = String(lang || 'pt-BR').toLowerCase();
  if (normalized.startsWith('en')) {
    return S1_STUDIO_TRANSLATIONS_EN_US;
  }
  return S1_STUDIO_TRANSLATIONS_PT_BR;
}

export function tStudioS1(
  lang: S1StudioLang | string,
  key: S1StudioTranslationKey,
  vars?: Record<string, string | number>,
): string {
  const dict = resolveS1StudioDictionary(lang);
  let template = dict[key] ?? S1_STUDIO_TRANSLATIONS_EN_US[key] ?? key;
  if (!vars) return template;
  for (const [k, v] of Object.entries(vars)) {
    template = template.split(`{${k}}`).join(String(v));
  }
  return template;
}
