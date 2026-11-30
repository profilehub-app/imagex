# IMAGEX v5.10.1 — Correção de Inicialização no Windows e Overhaul do Modo Seguro / Windows Startup Fix & Safe Mode Overhaul

## Português

### Correções e Melhorias Gerais
- **Inicialização no Windows após atualização:** Corrigida a falha em que o executável empacotado sem console (`IMAGEX.exe`) falhava ao abrir ou reiniciar automaticamente pelo atualizador.
- **Compatibilidade da Timeline e salvamento:** Corrigido o cruzamento de estado de vídeos salvos na Timeline (`saved-video-status`) para consultar apenas os itens solicitados sem bloquear o carregamento inicial nem outras operações do app.
- **Desempenho em bibliotecas grandes:** Reduzido drasticamente o tempo de alternância e inicialização do Modo Seguro ao fixar a leitura do pacote de conectores em memória durante a reconstrução da lista de ativos permitidos, além de reduzir retrabalho na ocultação local de arquivos.

### Correções no Filtro NSFW / Modo Seguro
- **Heurística multilíngue normalizada:** O classificador agora normaliza acentuação (Unicode NFKD), separa `CamelCase`, interpreta pontuação como delimitador e cobre termos explícitos em inglês, português, espanhol e cirílico com limites de palavra, incluindo análise do nome e caminho do arquivo local.
- **Herança automática em pastas dedicadas ($\ge 1$ item NSFW):** Quando uma pasta personalizada/de coleção (não genérica, fora de pastas mistas como `Geral`, `Extraídos` ou `Random`) possui ao menos um item classificado como NSFW, toda a pasta e os arquivos locais/não atribuídos dentro dela passam a ser ocultados no Modo Seguro, preservando mídias de origem segura verificada ou marcadas manualmente como `Safe`.
- **Aprendizado e preservação de origem ao ingerir mídias:** Sinais estruturais de HTML (`inspect_and_record_html`) e metadados `yt-dlp` (`age_limit`, flags) passam a registrar domínios aprendidos e preservar a origem `safety_origin_hint` mesmo quando o item é salvo com o Modo Seguro desligado.

### Novas Opções Avançadas do Modo Seguro (Desativadas por Padrão)
- **Ocultar mídias locais e cloud sem origem verificada:** Nova política estrita opcional em **Configurações $\to$ Modo Seguro $\to$ Políticas Avançadas** para ocultar arquivos sem URL externa segura nem override manual.
- **Scanner Visual Local (ONNX, download sob demanda):** O filtro padrão continua 100% determinístico e sem dependências de ML. Usuários que desejarem reforço visual podem baixar opcionalmente um modelo ONNX compacto (~84 MB) localmente para analisar miniaturas em disco com cache local por data de modificação (`mtime_ns`) e limiar configurável (`0.70`, `0.80` ou `0.90`), sem enviar nenhuma imagem para a nuvem.
- **Painel de Auditoria do Modo Seguro:** Disponível quando o Modo Seguro está desbloqueado para listar quantos vídeos, álbuns, pastas sem origem e domínios sem classificação continuam visíveis, com varredura automática de domínios da biblioteca e ações rápidas de classificação.

### Atualização no Windows
Se a `v5.10.0` não abrir após atualizar, feche o IMAGEX, baixe o `IMAGEX.exe` desta release e substitua o executável antigo na mesma pasta (mantendo a pasta `data/` e suas configurações).

---

## English

### General Fixes & Performance
- **Windows startup after updates:** Fixed an issue where launching or restarting `IMAGEX.exe` without a console could fail silently when triggered on Windows or by the self-updater.
- **Non-blocking Timeline matching:** Scoped Timeline `saved-video-status` lookups strictly to the requested items so library matching no longer stalls startup or unrelated requests.
- **Large-library Safe Mode speed:** Pinned connector bundle resolution in memory across `rebuild_safe_asset_allowlist()` and reduced redundant startup work when OS file hiding is enabled.

### Safe Mode / NSFW Filtering Fixes
- **Normalized multilingual heuristics:** Metadata scoring now applies Unicode NFKD diacritic folding, splits `CamelCase`, normalizes punctuation delimiters, checks local filenames/paths, and expands word-boundary coverage across English, Portuguese, Spanish, and Cyrillic explicit signals.
- **Dedicated-folder inheritance ($\ge 1$ NSFW item):** In non-generic user or collection folders (excluding shared catch-all folders), whenever at least one item is classified as NSFW, the dedicated folder and unattributed local files inside it automatically inherit NSFW status while keeping verified safe external items or manual `Safe` overrides visible.
- **Ingest-time provenance & live learning:** Structural HTML signals and `yt-dlp` metadata (`age_limit`, adult flags) now record learned domains and persist `safety_origin_hint` even if media is saved while Safe Mode is unlocked.

### Optional Advanced Safe Mode Controls (Default OFF)
- **Hide unattributed local & cloud media:** Opt-in strict mode in **Settings $\to$ Safe Mode $\to$ Advanced Policies** that hides unattributed local/cloud files lacking a verified safe URL or manual `Safe` override.
- **Optional On-Demand Local Visual Scanner (ONNX):** The default deterministic 5-tier filter remains zero-ML. Users who want pixel-level checks on local thumbnails can optionally download a compact (~84 MB) on-device ONNX model, run local thumbnail scans cached by file `mtime_ns`, and choose detection thresholds (`0.70`, `0.80`, or `0.90`) with zero cloud uploads.
- **Safe Mode Audit Panel:** When unlocked, lets you inspect remaining visible items, scan unrated domains across your library, and mark folders or hosts with one click.

### Updating on Windows
If `v5.10.0` fails to launch on Windows, close IMAGEX, download `IMAGEX.exe` from this release, and replace the executable in the same folder while keeping your existing `data/` folder and settings.
