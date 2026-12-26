# IMAGEX Motion System — Interações Vivas e Fofas (Lively & Cute)

> **Identidade de movimento do IMAGEX:** toda interação deve transmitir a sensação de que o app tem **vida própria** — responsivo, elástico, leve e **fofo/divertido de clicar**, sem nunca parecer lento, pesado ou travado.

Este documento é a referência oficial para animações, micro-interações e feedback sensorial em toda a interface do `frontend-mobile-preview`.

---

## 1. Princípios de Movimento

1. **Vivo e tátil (Spring Physics):** elementos reagem ao toque, hover e clique com curvas de mola (`linear(...)` com fallback `cubic-bezier(0.34, 1.56, 0.64, 1)`), com leve overshoot e acomodação orgânica — nunca transições lineares secas em micro-interações.
2. **Fofo e expressivo (Delight sem exagero):** ações de sucesso, curtidas, favoritos, salvamentos e notificações usam pequenos *boings*, *tilt-hops*, halos brilhantes (`.cute-halo-pulse`) e feedback sonoro suave (`soundEffects.ts`), tornando o uso divertido sem atrapalhar a densidade de estúdio.
3. **Rápido e nunca bloqueante:** micro-interações levam entre `180ms` e `440ms`. O usuário nunca espera uma animação terminar para clicar de novo.
4. **GPU-Only (60fps garantidos):** anime **apenas** `transform` (`translate`, `scale`, `rotate`) e `opacity`. Nunca anime `width`, `height`, `top`, `left` ou propriedades de layout durante interações contínuas.
5. **Nunca overshoot em `opacity`:** curvas `linear(...)` com overshoot (`> 1`) aplicam-se somente a `transform`/`scale`/`rotate`. `opacity` usa sempre curvas monotônicas (`ease-out` / `linear`) para evitar flicker.
6. **Sincronizado com Preferências e Acessibilidade:** toda nova animação DEVE respeitar `settings.disableAllAnimations`, `settings.animationSpeed` (`--anim-speed-duration` via `motionConfig.ts`) e `@media (prefers-reduced-motion: reduce)`.

---

## 2. Catálogo de Classes Prontas (`src/index.css`)

Reutilize as classes canônicas existentes em `frontend-mobile-preview/src/index.css` antes de criar novos keyframes:

| Classe CSS | Quando usar | Efeito |
|---|---|---|
| `.cute-press` | Botões de ação, pills, CTAs e controles clicáveis | Leve elevação no hover (`-1.5px`, `scale 1.05`) e compressão gostosa no clique (`scale 0.9`, `+1px`) com mola |
| `.cute-icon-btn` | Botões compactos de ícone (cards, toolbars, cabeçalhos, fechar) | Mesmo spring tátil de `.cute-press`, calibrado para ícones |
| `.cute-card-lift` | Cards clicáveis em grades e listas | Elevação suave no hover (`-2px`, `scale 1.01`) |
| `.cute-tilt-hop` | Wrapper `<span>` em ícones de pasta, download, ferramenta | Saltinho + inclinação fofa (`-8deg`, `scale 1.08`) ao passar o mouse no botão pai `.cute-icon-btn` |
| `.cute-nudge-ne` | Wrapper `<span>` em ícones de abrir link / ir para outra tela | Pequeno impulso para nordeste (`+1.5px, -1.5px`) no hover |
| `.cute-nudge-left` | Ícones de voltar (dentro de `.group/back`) | Impulso suave para a esquerda (`-3px`) no hover |
| `.heart-pop` | Coração ao favoritar/curtir | Estouro elástico com rotação (`-8deg` → `+5deg` → `0`) |
| `.bookmark-boing` | Salvar item, concluir download, check de confirmação | *Boing* elástico vertical com rotação fofa |
| `.follow-spring` | Confirmar ação de seguir / alertas de atenção | Pop elástico com micro-inclinação |
| `.cute-halo-pulse` | Anel absoluto (`pointer-events-none`) ao redor de ícones de sucesso/curtida/toast | Halo luminoso que expande e desaparece suavemente |
| `.cute-badge-pop` | Badges, contadores e ícones informativos que surgem dinamicamente | Entrada com overshoot elástico (`0.7` → `1.15` → `1`) |
| `.cute-toast-wiggle` | Ícone de notificação de erro | Balanço curto e expressivo (`-10deg` → `+8deg` → `0`) |
| `.animate-toast-in` / `.animate-toast-out` | Toasts flutuantes (`NotificationToastStack`) | Entrada spring com rotação sutil + fade linear separado, e saída suave |
| `.cute-toast-progress` | Barra de tempo restante no rodapé do toast | Redução fluida em `scaleX(1 → 0)`, pausada no hover |

> **Dica para ícones SVG (Lucide):** envolva o ícone em `<span className="inline-flex bookmark-boing">` ou `<span className="inline-flex cute-tilt-hop">` para animar o wrapper HTML em GPU sem distorcer o SVG.

---

## 3. Padrão de Feedback Completo para Ações do Usuário

Sempre que o usuário acionar uma operação importante (baixar mídia, salvar na galeria, copiar, exportar, excluir, alternar favorito):

1. **Resposta visual imediata no controle (`< 100ms`):**
   - Hover/clique com `.cute-icon-btn` / `.cute-press`.
   - Estado em andamento (`Loader2 animate-spin`) e estado concluído (`Check` com `.bookmark-boing` + `.cute-halo-pulse`).
2. **Notificação flutuante visível (`addNotification` → `NotificationToastStack`):**
   - Informar **o que aconteceu** e **onde foi salvo** (passar `filePath` para arquivos em disco ou `linkViewId` + `actionLabel` para itens na biblioteca interna).
   - Manter 100% bilíngue (`pt-BR` e `en-US`).
3. **Feedback sonoro harmonioso (`soundEffects.ts`):**
   - `addNotification` já dispara automaticamente `soundEffects.notify(type, settings.soundEnabled)` (`notifySuccess`, `notifyInfo`, `notifyWarning`, `notifyError`) com throttle contra rajadas.
   - Para micro-ações diretas (clique, favorito, lixeira), usar `soundEffects.click`, `soundEffects.star`, `soundEffects.trash` respeitando `settings.soundEnabled`.

---

## 4. Transições Globais (`src/services/motionConfig.ts`)

Para transições de maior porte (troca de tela, modais, gavetas, dock, player e lightbox), conecte sempre ao `motionConfig.ts`:

- `getSpeedClass(settings.animationSpeed)` → define `--anim-speed-duration` (`180ms` / `250ms` / `350ms` / `500ms`).
- `getDistanceClass(settings.animationDistance)` → controla amplitude de deslocamento.
- `getViewTransitionClass`, `getModalAnimationClass`, `getDrawerAnimationClass`, `getTaskDockAnimationClass`, `getVideoPlayerAnimationClass`, `getOpenAnimationClass`.

---

## 4.5 Gestos Táteis & Swipe 120Hz (Android APK & iOS Safari PWA)

Além das micro-interações *Lively & Cute* e das classes de `frontend-mobile-preview/src/services/motionConfig.ts`, todas as superfícies arrastáveis e móveis devem usar o motor 120Hz de `frontend-mobile-preview/src/services/motionGestures.ts`:

- **Física & presets:** `SpringController` + `SPRING_PRESETS` (`sheet`, `carousel`, `drawer`, `pull`, `bouncy`), `VelocityTracker` para projeção de release e `rubberBand` para over-scroll elástico.
- **Guarda de borda iOS/Android:** aplicar `getEdgeBackGuardPx` em qualquer gesto horizontal próximo às bordas da tela para não conflitar com o gesto nativo de voltar do iOS Safari.
- **Feedback & back-stack:** disparar `triggerHaptic` (`frontend-mobile-preview/src/services/haptics.ts`) nos limiares de ação/snap e registrar overlays em `frontend-mobile-preview/src/services/overlayBackStack.ts`.
- **Acessibilidade / kill-switch:** checar `isGlobalMotionDisabled()` (cobrindo `prefers-reduced-motion` e `disableAllAnimations`) sem quebrar o fechamento ou navegação do gesto.
- **Implementações de referência:** `LightboxModal.tsx`, `usePinchZoom.ts`, `usePullToRefresh.tsx`, `Sidebar.tsx`, `MusicNowPlaying.tsx`, `MusicPlayerBar.tsx`, `PhotoLightboxModal.tsx`, `ProfileTimelineView.tsx`, `TimelineWatchView.tsx`, `MusicBottomSheet.tsx` e `MusicTrackSwipeRow.tsx`.

---

## 5. Checklist Obrigatório para Qualquer Nova UI

- [ ] Botões e chips interativos usam `.cute-press` ou `.cute-icon-btn` (e `.cute-tilt-hop` / `.cute-nudge-ne` quando fizer sentido).
- [ ] Confirmações e estados de sucesso usam `.bookmark-boing` / `.heart-pop` / `.cute-badge-pop` + `.cute-halo-pulse` opcional.
- [ ] Novas classes com `@keyframes` estão dentro de `@media (prefers-reduced-motion: no-preference)` e listadas no bloco `@media (prefers-reduced-motion: reduce)` em `src/index.css`.
- [ ] O componente respeita `settings.disableAllAnimations` e `getSpeedClass(settings.animationSpeed)`.
- [ ] Nenhuma propriedade de layout (`width`, `height`, `top`, `left`) é animada em loop ou transição contínua.
- [ ] Nenhuma curva `linear(...)` com overshoot é aplicada a `opacity`.
- [ ] **Gestos swipe 120Hz conectados ao motor oficial:** overlays, drawers, bottom sheets, lightboxes, carrosséis e linhas arrastáveis usam `motionGestures.ts` (`SpringController`/`SPRING_PRESETS`/`VelocityTracker`/`rubberBand`), `motionConfig.ts`, `haptics.ts` e `overlayBackStack.ts`, respeitando `isGlobalMotionDisabled()`.
- [ ] **Guarda de borda iOS e `touch-action` validados:** gestos horizontais aplicam `getEdgeBackGuardPx` e `touch-action` explícito, sem colidir com o edge-back nativo do iOS Safari nem travar o scroll vertical no viewport mobile `390×844`.
