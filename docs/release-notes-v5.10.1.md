# IMAGEX v5.10.1 — Correção de inicialização no Windows / Windows startup fix

## Português

Corrigimos uma falha que impedia o app de abrir ou reiniciar após a atualização no Windows. O executável agora inicia normalmente quando é aberto sem console, inclusive pelo atualizador.

Reduzimos o trabalho repetido na inicialização quando o Modo Seguro está configurado para ocultar arquivos locais em bibliotecas grandes.

A Timeline verifica o estado de salvamento só dos vídeos solicitados, sem bloquear outras operações do app enquanto procura esses itens na biblioteca.

Se a v5.10.0 ficou sem abrir, feche o IMAGEX e baixe o `IMAGEX.exe` desta versão. Substitua o executável antigo na mesma pasta, mantendo o nome original se você o renomeou. Mantenha a pasta `data` e as configurações existentes.

## English

Fixed a Windows startup failure that could prevent the app from opening or restarting after an update. The executable now starts when launched without a console, including by the updater.

Reduced repeated startup work when Safe Mode hides local files in large libraries.

The Timeline checks saved status for the requested videos without blocking other app operations while it looks those items up in the library.

If v5.10.0 will not open, close IMAGEX and download `IMAGEX.exe` from this release. Replace the old executable in the same folder, keeping its original name if you renamed it. Keep your existing `data` folder and settings.
