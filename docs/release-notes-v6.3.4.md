# IMAGEX v6.3.4 — Release Notes

## Português (BR)

### Music Hub: reconexão automática, cache de faixas anteriores e pré-carregamento da próxima música
- **Reconexão automática inteligente na troca de faixas (iOS PWA e Desktop):** corrigido o travamento em *"Carregando..."* com o aviso *"Conexão lenta · tentando reconectar"* quando a conexão oscilava ou o app estava em segundo plano. Agora o player executa tentativas automáticas com backoff exponencial limitado (até 4 tentativas: `1s → 2s → 4s → 8s`, sem loop infinito), força renovação do stream no backend (`refresh=1`), retoma automaticamente ao voltar para primeiro plano (`visibilitychange`) ou recuperar a rede (`online`), exibe progresso claro no banner e aciona recarga real ao clicar em *"Tentar novamente"*.
- **Cache em RAM das músicas já tocadas (Voltar instantâneo):** as faixas reproduzidas recentemente ficam em cache LRU seguro na memória (isolado dos downloads offline permanentes, com limite de 8 faixas / 48 MB no iOS e 80 MB no Desktop e liberação automática de memória). Ao avançar e clicar em **Anterior**, a música anterior volta a tocar imediatamente sem recarregar da rede.
- **Pré-carregamento (prefetch) proativo da próxima faixa:** assim que a música atual termina de carregar por completo, o app já baixa e coloca em cache a próxima faixa da fila em segundo plano (com cancelamento automático ao mudar a fila e proteção contra retries excessivos), garantindo transição rápida e contínua ao fim da música atual.

### Reprodução HLS no iPhone (Safari), detecção de links removidos e menu da Galeria de Vídeos
- **Failover HLS reforçado no iOS AVFoundation:** proteção para evitar que playlists filhas e segmentos fMP4 (`&hls_child=1`) sejam sobrescritos pelo `master.m3u8` em erros temporários `5xx`, promoção da variante HD/SD (`720p`) na abertura inicial, renovação de sessão com bypass de cache quando necessário e maior tolerância de timeout no caminho rápido.
- **Detecção permanente de vídeos removidos na origem (`Broken / Deleted`):** identifica com proteção contra falsos positivos quando um vídeo foi permanentemente removido do provedor original, evitando tentativas infinitas de reprodução.
- **Menu multiplataforma nos cards da Galeria de Vídeos:** menu de ações renderizado via portal (popover no Desktop e bottom sheet no Mobile) com animações suaves e ações compatíveis com Safari para **Copiar link original** e **Abrir página original**.

### Windows 11: inicialização silenciosa e recuperação do ícone na bandeja
- **Autostart silencioso confiável:** corrigido bootstrap de `sys.path`, reconciliação com `StartupApproved\Run`, despertar automático (`gui_ready`) no modo `--background` e recuperação automática do ícone na bandeja do sistema após reinicialização do Explorer (`TaskbarCreated`).

---

## English

### Music Hub: bounded auto-reconnect, previous-track cache & proactive next-track prefetch
- **Bounded automatic reconnect & background recovery (iOS PWA & Desktop):** fixes playback stalls stuck on *"Loading..."* / *"Slow connection · reconnecting"* during track transitions or backgrounded listening. Adds bounded exponential-backoff retries (4 attempts: `1s → 2s → 4s → 8s`, no infinite loops), backend stream cache bypass (`refresh=1`), automatic recovery on `visibilitychange` (foreground) and `online` events, distinct active vs. exhausted banner states, and true stream refresh on *"Try again"*.
- **LRU RAM playback cache for recently played tracks (instant Previous):** keeps recently played tracks in an isolated, bounded in-memory Blob/ObjectURL cache (8 tracks / 48 MB on iOS, 80 MB on Desktop, with balanced pin-counting and Safe Mode cleanup) so pressing **Previous** plays immediately with zero network re-fetch.
- **Proactive next-track prefetch & seamless transition:** once the current track finishes loading, proactively prefetches the next queued track into cache (with queue-change abort, bounded failure cooldown, and >32 MB oversized skip) and performs synchronous `blob:` handoff when the current track ends.

### iOS Safari HLS failover, deleted-source detection & Video Gallery menu
- **Hardened iOS Safari HLS failover:** prevents child playlists and fMP4 segments (`&hls_child=1`) from being replaced by `master.m3u8` on upstream `5xx`, promotes `720p` startup variants over ultra-low renditions, and improves `VideoSessionCache` TTL/bypass behavior.
- **Permanent deleted-source detection (`Broken / Deleted`):** accurately detects permanently removed upstream videos with false-positive guards.
- **Multiplatform Video Gallery card menu:** portal-rendered Desktop popover and Mobile bottom sheet with Safari-compatible **Copy Original Link** and **Open Original Page** actions.

### Windows 11: silent autostart & system tray recovery
- **Reliable background startup:** fixes `sys.path` bootstrap, `StartupApproved\Run` reconciliation, `--background` `gui_ready` wake, and automatic system tray icon recovery on Explorer restart (`TaskbarCreated`).
