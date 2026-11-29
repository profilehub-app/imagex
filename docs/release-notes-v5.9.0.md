# IMAGEX v5.9.0

## Português

### Atualizador Autônomo (Windows `.exe`)
- **Substituição limpa no mesmo arquivo:** o download temporário, o backup de segurança e o script auxiliar agora rodam isolados na pasta temporária do sistema (`%TEMP%`), sem criar arquivos extras de atualização ou backup na Área de Trabalho.
- **Espera ativa e reinício automático:** o atualizador aguarda o processo e o bootloader do PyInstaller liberarem o executável, substitui o `IMAGEX.exe` com verificação binária (`fc /b`) e rollback automático em caso de falha, limpa os temporários e reinicia o aplicativo automaticamente.
- **Interface fiel ao modo executável:** o modal de atualização exibe as etapas reais do `.exe` e trata a desconexão esperada da troca sem exibir falso erro de rede.

### Notificações Flutuantes, Sons e Sistema de Movimento
- **Toasts interativos (`NotificationToastStack`):** downloads, exportações ZIP e ações concluídas exibem alertas flutuantes com barra de progresso, pausa ao passar o mouse e botão **Abrir pasta** direto no explorador de arquivos (`/api/system/reveal-file`).
- **Efeitos sonoros harmonizados:** novos tons dedicados para sucesso, aviso, informação e erro em `soundEffects.ts` com controle contra rajadas.
- **Identidade de movimento *Lively & Cute*:** micro-interações elásticas padronizadas (`docs/motion-system.md` e `DESIGN.md`) usando apenas `transform` e `opacity` na GPU, respeitando velocidade das animações e `prefers-reduced-motion`.
- **Controle da barra flutuante de tarefas:** nova opção em **Configurações** para exibir ou ocultar o dock inferior de tarefas (`showMiniTaskDock`).

### Player de Vídeo e Detecção de Mídias Salvas
- **HUD responsivo em palcos compactos:** o `UniversalVideoPlayer` adapta automaticamente o HUD central (`full`, `play-only` ou `none`) e o posicionamento do spinner conforme o tamanho do container.
- **Troca de qualidade inline contínua:** alternar qualidade em vídeos dentro do detalhe de álbum preserva posição e estado de reprodução com barra de ações integrada e feedback por item.
- **Correspondência precisa de vídeos e mídias salvas:** desembrulha URLs de proxy (`/api/proxy-video-stream`), remove parâmetros efêmeros de CDN e ignora títulos ou IDs genéricos para evitar colisões falsas entre pastas.

---

## English

### Autonomous Updater (Windows `.exe`)
- **Clean in-place replacement:** temporary downloads, rollback backups, and helper scripts now run in an isolated system temp folder (`%TEMP%`), preventing stray update or backup executables from appearing on the Desktop.
- **Lock-aware swap and automatic restart:** waits until the exiting process and PyInstaller bootloader release the executable lock, replaces `IMAGEX.exe` with `fc /b` binary verification and automatic rollback protection, removes staging files, and relaunches the updated app automatically.
- **Accurate executable update UI:** shows executable-specific progress steps and handles the expected swap disconnect cleanly without flashing a false network error.

### Floating Notifications, Sound Cues & Motion System
- **Interactive toast stack (`NotificationToastStack`):** finished downloads, ZIP exports, and library actions display animated floating toasts with pause-on-hover and a one-click **Open folder** action (`/api/system/reveal-file`).
- **Harmonized audio feedback:** dedicated synthesized tones for success, info, warning, and error notifications with burst throttling.
- **Lively & Cute Motion System:** standardized spring micro-interactions (`docs/motion-system.md` and `DESIGN.md`) using GPU-only `transform`/`opacity` animations that honor reduced-motion and speed settings.
- **Floating task dock toggle:** new Settings option to show or hide the bottom floating task dock (`showMiniTaskDock`).

### Video Player & Saved-Media Matching
- **Responsive compact-stage HUD:** `UniversalVideoPlayer` dynamically adapts the center touch HUD (`full`, `play-only`, or `none`) and buffering indicator to container dimensions.
- **Seamless inline quality switching:** switching stream quality inside album views preserves playback position and state with integrated inline action controls.
- **Accurate saved-media deduplication:** unwraps proxy stream URLs (`/api/proxy-video-stream`), strips ephemeral CDN tokens, and filters generic IDs/titles to prevent false folder collisions.
