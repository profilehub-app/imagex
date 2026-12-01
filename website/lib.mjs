export const DEFAULT_GITHUB_REPO = 'profilehub-app/imagex';

const GITHUB_REPO_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?\/[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?$/;

export function normalizeGithubRepo(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (
    !trimmed ||
    trimmed.includes('..') ||
    trimmed.toLowerCase().endsWith('.git') ||
    !GITHUB_REPO_RE.test(trimmed)
  ) {
    return DEFAULT_GITHUB_REPO;
  }
  return trimmed;
}

export function sanitizeExternalUrl(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

export function resolveLanguage({ search = '', stored = '' } = {}) {
  const params = new URLSearchParams(search.startsWith('?') ? search : `?${search}`);
  const queryLang = (params.get('lang') || '').trim().toLowerCase();
  if (queryLang === 'pt' || queryLang === 'pt-br') return 'pt-BR';
  if (queryLang === 'en' || queryLang === 'en-us') return 'en';
  const storedClean = String(stored || '').trim().toLowerCase();
  if (storedClean === 'pt' || storedClean === 'pt-br') return 'pt-BR';
  return 'en';
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}

export function selectReleaseAsset(releaseData, rawRepo) {
  const repo = normalizeGithubRepo(rawRepo);
  const fallbackUrl = `https://github.com/${repo}/releases/latest`;
  if (!releaseData || typeof releaseData !== 'object') {
    return {
      version: null,
      assetName: 'IMAGEX-Windows.zip',
      sizeBytes: 0,
      downloadUrl: fallbackUrl,
      releaseUrl: fallbackUrl,
    };
  }

  const version = typeof releaseData.tag_name === 'string' && releaseData.tag_name.trim()
    ? releaseData.tag_name.trim()
    : null;
  const releaseUrl = sanitizeExternalUrl(releaseData.html_url) || fallbackUrl;
  const assets = Array.isArray(releaseData.assets) ? releaseData.assets : [];

  const preferredZip = assets.find((a) => String(a?.name || '').toLowerCase() === 'imagex-windows.zip');
  const anyZip = preferredZip || assets.find((a) => String(a?.name || '').toLowerCase().endsWith('.zip'));
  const anyExe = assets.find((a) => String(a?.name || '').toLowerCase().endsWith('.exe'));
  const chosen = anyZip || anyExe || null;
  const chosenUrl = chosen ? sanitizeExternalUrl(chosen.browser_download_url) : '';

  return {
    version,
    assetName: chosen?.name || 'IMAGEX-Windows.zip',
    sizeBytes: Number(chosen?.size || 0),
    downloadUrl: chosenUrl || releaseUrl,
    releaseUrl,
  };
}

export const COPY = {
  en: {
    pageTitle: 'IMAGEX — Private Local Media Timeline, Smart Shorts & Web Stream',
    navRelease: "What’s new",
    navGuides: "Quick guides",
    releaseKicker: "Release notes",
    releaseHeading: "What’s new in ImageX v5.10.5",
    releaseIntro: "Two everyday fixes: a video library that fits your phone and Windows packages that can read video details out of the box.",
    releaseMobileTitle: "Video library fits the phone",
    releaseMobileBody: "Fixed unintended sideways scrolling in the mobile video library so you can browse without dragging the page back into place.",
    releaseProbeTitle: "Video details without extra setup",
    releaseProbeBody: "FFprobe is now bundled with the Windows builds. ImageX can read video duration, resolution, and frame rate without a separate installation.",
    releaseLink: "Read the v5.10.5 release notes",
    guidesHeading: "Quick guides",
    guidesIntro: "Start on your PC, open the same library on your phone, or get straight to the Timeline.",
    guideWindowsTitle: "Start on Windows",
    guideWindowsOne: "Download the Windows ZIP, extract it, and open IMAGEX.exe.",
    guideWindowsTwo: "If Chromium needs to be set up, let the first download finish. The offline ZIP already includes it.",
    guideWindowsLink: "Download and first-launch tips",
    guidePhoneTitle: "Open on iPhone or Android",
    guidePhoneOne: "Keep ImageX running on your PC and connect your phone to the same trusted Wi-Fi network.",
    guidePhoneTwo: "Open your PC’s local ImageX address in Safari on iPhone or Chrome on Android. To find it, run ipconfig on Windows and find the IPv4 address for the active connection. Do not use localhost on your phone.",
    guidePhoneExample: "Example format (use your PC’s actual address):",
    guidePhoneShortcut: "For faster access, use Add to Home Screen in Safari’s Share menu. On Chrome for Android, open the menu and look for the shortcut option.",
    guideTrayTitle: "Keep it running on Windows",
    guideTrayOne: "When you close the window, select Keep running in background if prompted, or choose that behavior in Settings.",
    guideTrayTwo: "Use the ImageX icon in the Windows notification area to reopen the window. Leave the PC awake while you browse from your phone.",
    guideTimelineTitle: "Build your Timeline",
    guideTimelineOne: "Open Timeline, then add a supported link from Sources or use Add first source by link if the feed is empty.",
    guideTimelineTwo: "Use the source and media filters to narrow the feed. Start with one source so it’s easy to see what was added.",
    guideTimelineLink: "See the real desktop Timeline",
    guideCaptureTitle: "Your first source on mobile",
    guideCaptureBody: "A close-up from the real v5.10.5 app on a fresh setup. Tap Add first source by link to start filling your Timeline.",
    guideCaptureLink: "Open the mobile screenshot",
    navFeatures: 'Features',
    navQuickStart: 'Install & Trust',
    navCommunity: 'Community',
    navDownload: 'Download Free',
    heroEyebrow: '100% Free • Runs Locally on Windows & Mobile Wi-Fi',
    heroTitle: 'One private timeline for your creators, galleries, and videos.',
    heroSubtitle:
      'Stop juggling dozens of browser tabs and bloated folders. Unify your favorite web feeds locally, stream with 0 MB on disk, and jump straight to the best moments with Smart Shorts.',
    ctaDownload: 'Download for Windows',
    ctaDownloadMetaFallback: 'Latest GitHub Release • Portable ZIP',
    ctaCommunity: 'Join Community',
    ctaDonate: 'Support Project',
    ctaSource: 'View Source on GitHub',
    previewLabel: 'Interactive product preview',
    tabTimeline: 'Unified Timeline',
    timelinePreviewJump: 'See the Timeline screenshot',
    timelinePreviewTitle: 'Timeline in action',
    timelinePreviewDescription: 'The desktop Timeline in v5.9.0 with a sample video, saved creators, and integrated sources.',
    timelinePreviewLink: 'Open full-size Timeline screenshot',
    tabShorts: 'Smart Shorts',
    tabStream: 'Web Stream (0 MB)',
    tabMobile: 'Mobile Wi-Fi',
    panelTimelineBadge: 'Profile Hub • Clean Start',
    panelTimelineTitle: 'Your creators and local batches in one feed',
    panelTimelineDesc:
      'Add creator links or local collections when you want. Filter by feed, inspect profiles without leaving the workspace, and pick exactly what to save.',
    panelShortsBadge: 'Gold / Silver / Bronze Climax Detection',
    panelShortsTitle: 'Skip the slow buildup automatically',
    panelShortsDesc:
      'Vertical 9:16 player with automatic highlight markers (15s, 30s, or 60s), persistent sound across swipes, and smart bandwidth preloading.',
    panelStreamBadge: 'Zero Disk Bloat',
    panelStreamTitle: 'Collect & watch without filling your SSD',
    panelStreamDesc:
      'Save direct video streams using 0 MB on disk, renew expired links automatically, or archive original-resolution albums locally whenever you want.',
    panelMobileBadge: 'PC Server -> Phone Browser',
    panelMobileTitle: 'Browse comfortably from your phone on local Wi-Fi',
    panelMobileDesc: 'Run IMAGEX on your PC and open http://<YOUR_IP>:8100 on a phone on the same Wi-Fi.',
    whyHeading: 'Built for privacy, speed, and zero clutter',
    whySubheading: 'Your library is stored on your PC by default. No ImageX account or subscription is required.',
    card1Title: 'Local media library',
    card1Desc: 'Organize and browse your media on your own PC, without an ImageX account.',
    card2Title: 'Original Resolution & Dedupe',
    card2Desc: 'Capture full-resolution galleries and videos, then automatically detect duplicate albums or lower-resolution copies.',
    card3Title: 'Smart Highlights & Scrubber',
    card3Desc: 'Spot peak moments visually on the timeline scrubber or browse them effortlessly inside the vertical Shorts feed.',
    card4Title: 'Open-Auditable Desktop + Web',
    card4Desc: 'Inspect the source code on GitHub, launch the portable IMAGEX.exe, or run straight from Python.',
    installHeading: 'Install in 60 seconds (and why SmartScreen appears)',
    installSubheading: 'Transparent instructions so you know exactly what you are running on Windows.',
    step1Title: '1. Download & Extract',
    step1Desc: 'Grab IMAGEX-Windows.zip from GitHub Releases and extract the folder anywhere on your PC.',
    step2Title: '2. Run IMAGEX.exe',
    step2Desc: 'Open IMAGEX.exe. Windows SmartScreen may show a warning for an unsigned executable. You can check the release checksum and public build logs before deciding whether to run it.',
    step2BuildLogs: 'View GitHub Actions Build Logs ->',
    step3Title: '3. Optional Python / Chromium',
    step3Desc: 'Prefer running from source, or need full browser-backed extraction? Run python -m playwright install chromium and python -m src.main directly from the repo.',
    firstRunTipsTitle: "First-launch tips",
    firstRunZipTitle: "Which ZIP should I download?",
    firstRunZipDescription: "The standard ZIP downloads Chromium in the background the first time you open the app. The offline ZIP already includes it.",
    firstRunOfflineLink: "Find the offline ZIP",
    firstRunTimelineTitle: "Why is the Timeline empty?",
    firstRunTimelineDescription: "Open Timeline → Integrated Networks and paste a supported link, such as a public YouTube channel.",
    communityHeading: 'Free forever. Sustained by the community.',
    communityDesc:
      'IMAGEX never locks features behind paywalls or ads. Join our English-first Discord (with a dedicated #pt-br-chat channel) to request features, share setup tips, or donate voluntarily to keep development moving.',
    communityPendingNotice:
      'Community and donation links are being finalized — check GitHub Releases for updates or add your URLs in website/config.js.',
    donateSecondaryLabel: 'Alternative Support',
    footerLicense: 'IMAGEX • Proprietary Source-Available Desktop & Local Web Suite.',
    footerPrivacy: 'Data and privacy',
  },
  'pt-BR': {
    pageTitle: 'IMAGEX — Timeline Privada Local, Smart Shorts e Web Stream',
    navRelease: "Novidades",
    navGuides: "Guias rápidos",
    releaseKicker: "Notas da versão",
    releaseHeading: "O que mudou no ImageX v5.10.5",
    releaseIntro: "Duas melhorias no uso diário: a biblioteca de vídeos cabe na tela do celular e os pacotes do Windows já leem os detalhes dos vídeos.",
    releaseMobileTitle: "Biblioteca de vídeos ajustada ao celular",
    releaseMobileBody: "Corrigimos a rolagem lateral indevida na biblioteca de vídeos. Agora você pode navegar sem ter que arrastar a página de volta.",
    releaseProbeTitle: "Detalhes dos vídeos sem instalação extra",
    releaseProbeBody: "O FFprobe agora vem nos pacotes do Windows. O ImageX lê a duração, a resolução e a taxa de quadros sem uma instalação separada.",
    releaseLink: "Leia as notas da versão v5.10.5",
    guidesHeading: "Guias rápidos",
    guidesIntro: "Comece no PC, abra a mesma biblioteca no celular ou vá direto para a Timeline.",
    guideWindowsTitle: "Comece no Windows",
    guideWindowsOne: "Baixe o ZIP para Windows, extraia a pasta e abra o IMAGEX.exe.",
    guideWindowsTwo: "Se o Chromium precisar ser configurado, aguarde o primeiro download. O ZIP offline já inclui o Chromium.",
    guideWindowsLink: "Download e dicas para começar",
    guidePhoneTitle: "Abra no iPhone ou Android",
    guidePhoneOne: "Mantenha o ImageX rodando no PC e conecte o celular à mesma rede Wi-Fi de confiança.",
    guidePhoneTwo: "Abra o endereço local do ImageX no Safari do iPhone ou no Chrome do Android. Para encontrar o endereço, rode ipconfig no Windows e procure o IPv4 da conexão ativa. Não use localhost no celular.",
    guidePhoneExample: "Exemplo de formato (use o endereço real do seu PC):",
    guidePhoneShortcut: "Para acessar mais rápido, use Adicionar à Tela de Início no menu Compartilhar do Safari. No Chrome para Android, procure a opção de criar atalho no menu.",
    guideTrayTitle: "Mantenha o app em segundo plano no Windows",
    guideTrayOne: "Ao fechar a janela, selecione Manter em segundo plano se a opção aparecer, ou escolha esse comportamento nas Configurações.",
    guideTrayTwo: "Use o ícone do ImageX na área de notificação do Windows para reabrir a janela. Mantenha o PC ligado e fora do modo de suspensão para navegar pelo celular.",
    guideTimelineTitle: "Monte sua Timeline",
    guideTimelineOne: "Abra a Timeline e adicione um link compatível em Fontes. Se o feed estiver vazio, use o botão para adicionar a primeira fonte por link.",
    guideTimelineTwo: "Filtre por fonte ou tipo de mídia para ver o que interessa. Comece com uma fonte só para identificar o que foi adicionado.",
    guideTimelineLink: "Veja a Timeline real no desktop",
    guideCaptureTitle: "Sua primeira fonte no celular",
    guideCaptureBody: "Detalhe da interface real do v5.10.5 em uma instalação nova. No seu app, adicione a primeira fonte por link para começar a preencher a Timeline.",
    guideCaptureLink: "Abra a captura de tela do celular",
    navFeatures: 'Recursos',
    navQuickStart: 'Instalar & Segurança',
    navCommunity: 'Comunidade',
    navDownload: 'Baixar Grátis',
    heroEyebrow: '100% Gratuito • Roda Localmente no Windows e Celular (Wi-Fi)',
    heroTitle: 'Uma timeline privada para seus criadores, galerias e vídeos.',
    heroSubtitle:
      'Chega de dezenas de abas abertas e pastas bagunçadas. Reúna seus feeds favoritos localmente, assista via Web Stream ocupando 0 MB no disco e pule direto para os melhores momentos no Smart Shorts.',
    ctaDownload: 'Baixar para Windows',
    ctaDownloadMetaFallback: 'Última Release no GitHub • ZIP Portátil',
    ctaCommunity: 'Entrar na Comunidade',
    ctaDonate: 'Apoiar o Projeto',
    ctaSource: 'Ver Código no GitHub',
    previewLabel: 'Prévia interativa do aplicativo',
    tabTimeline: 'Timeline Unificada',
    timelinePreviewJump: 'Ver a captura da Timeline',
    timelinePreviewTitle: 'Timeline em uso',
    timelinePreviewDescription: 'A Timeline no desktop na v5.9.0, com um vídeo de exemplo, criadores salvos e fontes integradas.',
    timelinePreviewLink: 'Abrir captura da Timeline em tamanho original',
    tabShorts: 'Smart Shorts',
    tabStream: 'Web Stream (0 MB)',
    tabMobile: 'Celular via Wi-Fi',
    panelTimelineBadge: 'Profile Hub • Início Limpo',
    panelTimelineTitle: 'Seus criadores e lotes locais em um só feed',
    panelTimelineDesc:
      'Adicione links de criadores ou lotes locais quando quiser. Filtre por fonte, explore perfis sem sair da tela e escolha exatamente o que salvar.',
    panelShortsBadge: 'Detecção de Clímax Ouro / Prata / Bronze',
    panelShortsTitle: 'Pule direto para os melhores momentos',
    panelShortsDesc:
      'Player vertical 9:16 com marcadores automáticos de destaque (15s, 30s ou 60s), áudio contínuo ao rolar e pré-carregamento inteligente.',
    panelStreamBadge: 'Sem Lotar o SSD',
    panelStreamTitle: 'Organize e assista ocupando 0 MB no disco',
    panelStreamDesc:
      'Salve vídeos como Web Stream com zero peso no HD, renove links expirados automaticamente ou baixe álbuns em resolução máxima original.',
    panelMobileBadge: 'Servidor no PC -> Navegador do Celular',
    panelMobileTitle: 'Use deitado no celular pela sua rede Wi-Fi local',
    panelMobileDesc: 'Rode o IMAGEX no PC e abra http://<SEU_IP>:8100 no celular conectado ao mesmo Wi-Fi.',
    whyHeading: 'Feito para privacidade, velocidade e organização',
    whySubheading: 'Por padrão, sua biblioteca fica no seu PC. Não é preciso criar conta no ImageX nem assinar nada.',
    card1Title: 'Biblioteca de mídia local',
    card1Desc: 'Organize e veja suas mídias no seu próprio PC, sem precisar de uma conta no ImageX.',
    card2Title: 'Resolução Máxima & Anti-Duplicatas',
    card2Desc: 'Extraia álbuns e vídeos na qualidade original e limpe coleções repetidas ou cópias de baixa resolução automaticamente.',
    card3Title: 'Destaques Inteligentes na Barra',
    card3Desc: 'Veja os picos do vídeo na barra do player ou navegue direto pelos melhores trechos no feed vertical de Shorts.',
    card4Title: 'Código Auditável no GitHub',
    card4Desc: 'Confira o código-fonte aberto para auditoria, baixe o IMAGEX.exe portátil ou execute direto via Python.',
    installHeading: 'Instale em 60 segundos (e entenda o aviso do Windows)',
    installSubheading: 'Transparência total antes de abrir qualquer executável no seu PC.',
    step1Title: '1. Baixe e Extraia',
    step1Desc: 'Baixe o IMAGEX-Windows.zip nas Releases do GitHub e extraia a pasta em qualquer local do Windows.',
    step2Title: '2. Execute o IMAGEX.exe',
    step2Desc: 'Abra o IMAGEX.exe. O SmartScreen do Windows pode alertar sobre um executável sem assinatura. Confira a soma de verificação na release e os registros da compilação antes de decidir se quer executá-lo.',
    step2BuildLogs: 'Ver logs de compilação no GitHub Actions ->',
    step3Title: '3. Python / Chromium Opcional',
    step3Desc: 'Prefere rodar direto pelo código-fonte ou usar recursos com navegador automatizado? Execute python -m playwright install chromium e python -m src.main.',
    firstRunTipsTitle: "Dicas pra começar",
    firstRunZipTitle: "Qual ZIP devo baixar?",
    firstRunZipDescription: "O ZIP padrão baixa o Chromium em segundo plano na primeira abertura. O ZIP offline já inclui esse componente.",
    firstRunOfflineLink: "Ver ZIP offline",
    firstRunTimelineTitle: "Por que a Timeline está vazia?",
    firstRunTimelineDescription: "Abra Timeline → Redes Integradas e cole um link compatível, como o de um canal público do YouTube.",
    communityHeading: 'Gratuito para sempre. Mantido pela comunidade.',
    communityDesc:
      'O IMAGEX nunca trava funções atrás de assinatura ou anúncios. Entre no nosso Discord principal em inglês (com canal dedicado #pt-br-chat) para sugerir recursos, tirar dúvidas ou doar voluntariamente para manter o projeto ativo.',
    communityPendingNotice:
      'Os links da comunidade e de doação estão sendo finalizados — acompanhe as Releases do GitHub ou preencha website/config.js.',
    donateSecondaryLabel: 'Outra Forma de Apoio',
    footerLicense: 'IMAGEX • Suíte Desktop e Web Local Source-Available.',
    footerPrivacy: 'Dados e privacidade',
  },
};
