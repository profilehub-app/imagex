---
trigger: always_on
description: Guardrails permanentes e Single Source of Truth do IMAGEX (movimento, swipe Android/iOS e invariantes)
---

# IMAGEX — Ponte de Contexto (Windsurf / Codeium)

O **IMAGEX** é um aplicativo multiplataforma **animado e tátil** (**Windows Desktop + Android APK + iOS Safari PWA**). Animações fluidas e gestos de swipe nativos são parte estrutural da identidade do produto — **obrigatórios**, nunca opcionais, decorativos ou removíveis.

Toda alteração de UI, navegação, modal, drawer, bottom sheet, lightbox, player, galeria ou feed DEVE preservar o contrato de movimento **Lively & Cute / Híbrida Viva** e os gestos de swipe 120Hz definidos em `frontend-mobile-preview/src/services/motionGestures.ts`, `frontend-mobile-preview/src/services/motionConfig.ts` e `docs/motion-system.md`, garantindo paridade real em **Android APK** e **iOS Safari PWA**.

Este arquivo é apenas uma **ponte (Single Source of Truth)** para evitar duplicação de regras. Antes de planejar ou editar qualquer código, leia as fontes canônicas abaixo:

## Leitura Obrigatória (Ordem de Precedência)
1. `AGENTS.md` — Arquitetura permanente de UI/UX, movimento, gestos swipe Android/iOS, som e anti-regressão.
2. `AGENTS.context.md` — Protocolo de Context Engineering & Harness Engineering (porteiro).
3. `PROJECT_RULES.md` — Módulos imutáveis e regra de i18n 100%.
4. `docs/motion-system.md` — Sistema de movimento, `motionConfig.ts` e gestos de swipe 120Hz.
5. `docs/architecture/CAPABILITY_INDEX.md` — Capacidades já existentes (reusar antes de criar).
6. `docs/architecture/INVARIANTS_AND_ADRS.md` — Invariantes intocáveis (`INV-001`..`INV-029`).
7. `AGENTS.md` local da pasta editada (ex.: `frontend-mobile-preview/AGENTS.md`).

## Regras Críticas de Execução
- **Mobile-First & Multiplataforma Adaptativo (`INV-029`):** projete e valide primeiro em mobile (`390×844`/`375×667`) consultando `frontend-mobile-preview/src/services/clientPlatform.ts` (`useClientPlatform()`) e separando `clientPlatform` de `serverHost`.
- Nunca remova, simplifique ou desative animações táteis ou gestos de swipe no Android APK ou iOS Safari PWA.
- Nunca altere módulos marcados como imutáveis nem quebre invariantes `INV-*` ou paridade bilíngue (`pt-BR`/`en-US`).
- Ao concluir alterações relevantes, valide com os gates oficiais do repositório.

## Validação Obrigatória
```bash
python scripts/verify_ai_guardrails.py --docs-only
python scripts/run_regression_gate.py
```

Não duplique regras aqui: atualize sempre os arquivos canônicos listados acima.
