# Backend de musica: guia para o novo frontend

Esta branch parte da main em 845ce12. O frontend e o player de video da main
foram preservados. Nenhum componente do prototipo Music Lab foi portado.

## Desenvolver localmente

No PowerShell, a partir desta pasta:

```powershell
$env:IMAGEX_MUSIC_LAB = '1'
python -m uvicorn src.server.server:app --host 127.0.0.1 --port 61084
```

Use o mesmo origin para frontend e API (inclusive em desenvolvimento; use
proxy local com host/origin coerentes se necessario). A API fica desligada sem
a variavel, retorna 404 fora de loopback e bloqueia itens nao classificados em
Safe Mode (403). Nao tente contornar isso no frontend. FFmpeg e FFprobe precisam
estar disponiveis no ambiente de teste. Os dados ficam no diretório local
data/music, separado da biblioteca de video.

## API atual

- GET /api/music/catalog: faixas locais, playlists e suas entradas.
- POST /api/music/youtube/preview: JSON {"url":"..."}; consulta metadados
  sem salvar audio.
- POST /api/music/youtube/offline: JSON {"url":"...","quality":"balanced"};
  salva uma faixa como MP3. Para album ou playlist, use a previa e processe
  as faixas em ordem, uma por vez, com tratamento de falhas. Valores aceitos:
  compact, balanced, high. Bitrate de saida nao mede a fidelidade da fonte.
- POST /api/music/tracks: corpo binario e header X-ImageX-Filename.
- POST /api/music/playlists: JSON com name e items [{track_id}]; id da
  playlist e das entradas para edicao (consulte o modelo em music_router.py).
- GET/HEAD /api/music/tracks/{id}/audio: audio local, com Range. Use
  ?attachment=true para exportar. GET /api/music/tracks/{id}/lyrics quando
  houver letra embutida.
- POST /api/music/offline/videos/{video_id}: exporta audio de video ja
  salvo e autorizado na biblioteca de video.

O recurso atual nao inclui streaming de fonte remota, capa automatica de
edicao nem offline independente no celular. Nao apresente essas funcoes como
prontas. Veja music-experience-roadmap.md para as etapas seguintes.
