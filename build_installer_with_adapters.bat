@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

set "ADAPTERS_FILE=config\connectors.adapters.local.json"
if not exist "%ADAPTERS_FILE%" (
    echo [ERRO] Arquivo %ADAPTERS_FILE% nao encontrado na pasta do projeto.
    pause
    exit /b 1
)

echo ==============================================================
echo  IMAGEX - Build Installer com Native Adapters Embutidos
echo ==============================================================
echo.

python -c "import json, os, subprocess, sys; from pathlib import Path; payload = json.loads(Path('config/connectors.adapters.local.json').read_text(encoding='utf-8')); exp = {g: {r['id'].strip().lower(): {'contentRating': r['contentRating'], **({'properties': {k2: r[k1] for k1, k2 in (('extractor','extractor'),('originUrl','origin_url'),('canonicalHost','canonical_host')) if k1 in r}} if any(k in r for k in ('extractor','originUrl','canonicalHost')) else {})} for r in rows} for g, rows in payload.items()}; env = {**os.environ, 'IMAGEX_DEFAULT_CONNECTORS_JSON': json.dumps(payload, ensure_ascii=False), 'IMAGEX_DEFAULT_CONNECTORS_EXPECTATIONS_JSON': json.dumps(exp, ensure_ascii=False)}; sys.exit(subprocess.call(['cmd', '/c', 'build_installer.bat'], env=env))"
exit /b %errorlevel%
