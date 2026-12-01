# IMAGEX v5.10.3 — Timeline, reprodução e instalação limpa / Timeline, playback and clean installs

## Português

### Timeline e reprodução

- **Vídeos sem resolução informada:** a Timeline consegue usar um vídeo progressivo identificado na página mesmo quando a origem não informa sua altura. A reprodução não cria uma opção de qualidade fictícia.
- **Renovação de reprodução:** o player pode recuperar um endereço de vídeo expirado e apresenta falha quando não há um novo endereço disponível.
- **Descoberta por URL:** instalações limpas podem adicionar uma fonte pelo fluxo de integração. Uma capacidade que precisa de uma origem configurada deixa de ser apresentada quando ela não está disponível.
- **Fechamento no Windows:** o pedido de confirmação de fechamento é encaminhado sem bloquear a janela durante a comunicação com a interface.
- **Exibição no celular:** ajustes na área visível e na barra de status melhoram a apresentação em dispositivos móveis.

### Modo Seguro e distribuição

- **Marcadores de idade:** o filtro básico volta a reconhecer `18+` e `+18`, inclusive com o scanner visual desligado.
- **Verificações de segurança:** um bloqueio identificado durante a extração de metadados é preservado na resolução de vídeo.
- **Builds consistentes:** os processos de geração do executável compartilham a preparação dos conectores. Instalações sem padrões distribuídos continuam usando a descoberta por URL.

---

## English

### Timeline and playback

- **Videos without a reported resolution:** the Timeline can play a progressive video found on a page even when its height is unavailable, without creating a fictitious quality option.
- **Playback renewal:** the player can recover an expired video address and reports failure when no replacement is available.
- **URL discovery:** clean installations can add a source through the integration flow. A capability that needs a configured origin is no longer offered when that origin is unavailable.
- **Closing on Windows:** the close confirmation request no longer blocks the window while communicating with the interface.
- **Mobile display:** viewport and status bar adjustments improve presentation on mobile devices.

### Safe Mode and distribution

- **Age markers:** the basic filter recognizes `18+` and `+18` again, including when the visual scanner is disabled.
- **Safety checks:** a block identified during metadata extraction is preserved during video resolution.
- **Consistent builds:** executable build paths share connector preparation. Installations without distributed defaults can still discover sources by URL.
