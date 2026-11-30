# IMAGEX v5.10.2 — Modo Segundo Plano no Windows, Runtime Visual e Consolidação do Modo Seguro / Windows Tray Mode, Visual Runtime & Safe Mode Reconciliation

## Português

### Novidades e Melhorias
- **Modo Segundo Plano e Bandeja do Windows:** Agora você pode escolher entre perguntar, manter o IMAGEX ativo discretamente na bandeja do sistema ao fechar a janela ou encerrar completamente, com ativação automática de janela única ao reabrir o app, opção de iniciar silenciosamente com o Windows e alertas nativos do Windows.
- **Notificações e Guia de Anúncios:** Adicionado suporte a envio nativo no desktop (`desktop_os`), padrão `https://ntfy.sh` para notificações via ntfy e documentação de publicação em `docs/announcements-guide.md`.
- **Túnel Mobile e Links da Comunidade:** Novo inicializador Python para acesso remoto via Cloudflare Tunnel (`scripts/start_mobile_tunnel.py`) e links públicos padrão de comunidade e apoio no aplicativo.

### Correções de Empacotamento e Modo Seguro
- **Runtime do Scanner Visual no `.exe`:** Garantido o empacotamento de `numpy`, `onnxruntime` e `PIL.Image` no executável Windows (build leve e offline), com validação automática de inicialização no fluxo de release.
- **Arquitetura Agnóstica e Proteções do Modo Seguro:** Restauradas a inspeção genérica de respostas e flags de sensibilidade na Timeline, a verificação de URLs permitidas nas recomendações, os utilitários agnósticos de fontes integradas, a ponte isolada de limpeza de cache da extensão e a cobertura integral dos testes de segurança.

---

## English

### New Features & Improvements
- **Windows System Tray & Background Mode:** Choose whether closing the window asks, minimizes IMAGEX quietly to the Windows system tray, or quits completely, with single-instance window wake-up, optional silent Windows startup, and native Windows desktop notifications.
- **Notifications & Announcements Guide:** Added native desktop notification delivery (`desktop_os`), a `https://ntfy.sh` default for ntfy alerts, and publishing documentation in `docs/announcements-guide.md`.
- **Mobile Tunnel & Community Defaults:** Added the Python Cloudflare Tunnel launcher (`scripts/start_mobile_tunnel.py`) and built-in default community/support links.

### Packaging & Safe Mode Fixes
- **Packaged Visual Scanner Runtime:** Bundled `numpy`, `onnxruntime`, and `PIL.Image` into the Windows executable builds (light and offline) with automated packaged runtime verification in the release workflow.
- **Safe Mode & Source-Agnostic Reconciliation:** Restored generic, source-agnostic timeline response inspection and sensitivity flag checks, per-URL recommendation safety checks, built-in source helper lookups, isolated extension session cache clearing, and full safety test coverage.
