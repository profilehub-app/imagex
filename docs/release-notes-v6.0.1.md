# IMAGEX v6.0.1

## English

**IMAGEX v6.0.1** is a focused reliability, playback, and Windows desktop update release building on v6.0.0:

### Auto-Update & Native Windows Pipeline
- **Automatic Relaunch After Silent Update:** Fixed `installer/imagex.iss` (`skipifnotsilent`) so installed builds automatically reopen `IMAGEX.exe` as soon as a silent `/VERYSILENT` update completes.
- **Faster Startup Update Detection:** Desktop startup now checks for updates `2.5s` after safety hydration completes (independent of background library sync) and refreshes `"no update"` checks every 2 minutes instead of 15 minutes.
- **Automated CI Installer & Verifiable Releases:** GitHub Actions now automatically compiles `IMAGEX-Setup-6.0.1.exe`, generates `SHA256SUMS.txt`, signs SLSA Build Provenance Attestations, and adds 1-click VirusTotal verification links directly to the Release page.

### Video Playback, Profile Hub & Music Hub Fixes
- **Playback Diagnostics & Universal Video Engine:** Improved playback error diagnostics, bilingual labels, and stream recovery handling across desktop and mobile players.
- **Profile Hub & Video Portal Resilience:** Hardened profile manifest resolution, worker scheduling, service pagination/handling, and Timeline post card rendering.
- **Music Hub LAN & Export:** Refined LAN pairing/export context behavior and test coverage.

> The Windows packages include FFprobe, a separate program from the FFmpeg project under LGPL 2.1 or later. `FFprobe-Source.zip` contains its corresponding source, license, and build script.

---

## Português

**IMAGEX v6.0.1** traz melhorias de confiabilidade, reprodução e atualização automática no Windows sobre a base da v6.0.0:

### Auto-Update & Pipeline Nativo Windows
- **Reabertura Automática Após Atualização Silenciosa:** Corrigido `installer/imagex.iss` (`skipifnotsilent`) para que o app instalado reabra o `IMAGEX.exe` automaticamente assim que o instalador silencioso `/VERYSILENT` terminar.
- **Detecção de Atualização Mais Rápida:** Ao abrir o app, a verificação silenciosa agora roda `2,5s` após a inicialização da camada de segurança (sem esperar toda a sincronização da biblioteca), com cache reduzido para 2 minutos quando ainda não há release nova.
- **Instalador e Verificação Automáticos no GitHub:** O GitHub Actions agora gera o `IMAGEX-Setup-6.0.1.exe`, o `SHA256SUMS.txt`, a assinatura SLSA Build Provenance e os links clicáveis do VirusTotal diretamente na Release.

### Correções em Vídeo, Profile Hub & Music Hub
- **Diagnósticos e Motor Universal de Vídeo:** Melhorias nos diagnósticos de reprodução, mensagens bilíngues e recuperação de streams.
- **Resiliência no Profile Hub e Portais de Vídeo:** Ajustes no manifesto, workers, paginação de perfis e exibição de cards na Timeline.
- **Music Hub LAN & Exportação:** Refinamentos no contexto de exportação e acesso LAN.

> Os pacotes do Windows incluem o FFprobe, um programa separado do projeto FFmpeg sob a licença LGPL 2.1 ou posterior. O arquivo `FFprobe-Source.zip` reúne o código-fonte correspondente, a licença e o script de compilação.
