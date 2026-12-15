# -*- mode: python ; coding: utf-8 -*-
from PyInstaller.utils.hooks import collect_all, get_package_paths

import os
import importlib
import importlib.util
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory

# Fail the build rather than ship an executable missing the optional scanner runtime.
for _module in ('numpy', 'onnxruntime', 'PIL.Image'):
    importlib.import_module(_module)

datas = [
    ('frontend-mobile-preview/dist', 'frontend-mobile-preview/dist'),
    ('assets', 'assets')
]

# Include the IMAGEX Studio pinned ONNX/model manifest if present in the workspace.
_studio_manifest = Path(SPECPATH) / 'src' / 'server' / 'studio' / 'models_manifest.json'
if _studio_manifest.is_file():
    datas.append((str(_studio_manifest), 'src/server/studio'))

# Only explicitly staged distributable defaults can go into the executable.
# The editable workstation configuration must never be picked up by a build.
_DEFAULT_CONNECTORS = os.environ.get('IMAGEX_PREPARED_CONNECTORS_FILE', '')
if not _DEFAULT_CONNECTORS or not os.path.isfile(_DEFAULT_CONNECTORS):
    raise SystemExit('Prepare distribution defaults before running the executable build.')
if os.path.basename(_DEFAULT_CONNECTORS) != 'connectors.defaults.json':
    raise SystemExit('The prepared distribution defaults have an unexpected filename.')
datas.append((_DEFAULT_CONNECTORS, 'config'))
binaries = []
runtime_hooks = []
if sys.platform == "win32":
    _probe_stage = TemporaryDirectory(prefix="imagex-ffprobe-build-")
    _probe_dir = Path(_probe_stage.name)
    _scripts = Path(SPECPATH) / "scripts"
    _stager = runpy.run_path(str(_scripts / "stage_windows_ffprobe.py"))
    _stage_fn = _stager.get("stage_media_tools") or _stager["stage"]
    _stage_fn(_probe_dir)
    # Keep the verified standalone tools byte-for-byte; they are not linked DLLs.
    datas.extend(
        (str(_probe_dir / name), "media-tools")
        for name in ("ffmpeg.exe", "ffprobe.exe", "LICENSE", "NOTICE.txt")
        if (_probe_dir / name).is_file()
    )
    runtime_hooks.append(str(_scripts / "pyinstaller_ffprobe_hook.py"))

hiddenimports = [
    'uvicorn.logging',
    'uvicorn.loops.auto',
    'uvicorn.protocols.http.auto',
    'uvicorn.lifespan.on',
    'numpy',
    'onnxruntime',
    'PIL.Image',
]


def _collect_optional(package_name):
    try:
        if importlib.util.find_spec(package_name) is None:
            return [], [], []
    except (ImportError, ModuleNotFoundError, ValueError):
        return [], [], []
    try:
        return collect_all(package_name)
    except Exception:
        return [], [], []


tmp_ret = collect_all('src')
datas += tmp_ret[0]; binaries += tmp_ret[1]; hiddenimports += tmp_ret[2]
tmp_ret = collect_all('webview')
datas += tmp_ret[0]; binaries += tmp_ret[1]; hiddenimports += tmp_ret[2]
tmp_ret = collect_all('playwright')
datas += tmp_ret[0]; binaries += tmp_ret[1]; hiddenimports += tmp_ret[2]

# Collect IMAGEX Studio native/asset packages safely when installed (GAP-A04 / IND-04).
for _studio_pkg in ('onnxruntime', 'ctranslate2', 'faster_whisper', 'cv2', 'sentencepiece', 'pillow_heif'):
    _d, _b, _h = _collect_optional(_studio_pkg)
    datas += _d
    binaries += _b
    hiddenimports += _h

# Playwright's hermetic installer downloads both modes into its driver package.
# Keep Chromium files at exactly that layout inside the executable bundle.
_driver = Path(get_package_paths('playwright')[1]) / 'driver' / 'package'
_browser_dir = _driver / '.local-browsers'
datas = [(src, dst) for src, dst in datas if '.local-browsers' not in Path(src).parts]
# Do not pass browser binaries through PyInstaller/UPX processing.
binaries = [(src, dst) for src, dst in binaries if '.local-browsers' not in Path(src).parts]
if os.environ.get("IMAGEX_OFFLINE_BUILD") == "1":
    for _pattern in (
        'chromium-*/chrome-win*/chrome.exe',
        'chromium_headless_shell-*/chrome-headless-shell-win*/chrome-headless-shell.exe',
    ):
        if not any(_browser_dir.glob(_pattern)):
            raise SystemExit('Chromium bundle incomplete. Run python scripts/install_dependencies.py --build --offline first.')
    # Keep this path short: the one-file archive may unpack under a deep Windows TEMP.
    _bundle_prefix = 'b'
    for _component in _browser_dir.iterdir():
        if _component.is_dir() and _component.name.startswith(('chromium-', 'chromium_headless_shell-', 'ffmpeg-', 'winldd-')):
            datas.append((str(_component), f'{_bundle_prefix}/{_component.name}'))
tmp_ret = collect_all('selectolax')
datas += tmp_ret[0]; binaries += tmp_ret[1]; hiddenimports += tmp_ret[2]


a = Analysis(
    ['src/main.py'],
    pathex=['.'],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=runtime_hooks,
    excludes=[
        'torch',
        'torchvision',
        'torchaudio',
        'scipy',
        'matplotlib',
        'sympy',
        'numba',
        'llvmlite',
        'tensorboard',
        'moderngl',
    ],
    noarchive=False,
    optimize=0,
)
# Playwright's hook can add the default hermetic layout a second time.
# Keep only the explicit short-path copy of the browser payload.
_auto_browser_prefix = 'playwright/driver/package/.local-browsers/'
a.datas = [entry for entry in a.datas if not entry[0].replace(chr(92), '/').startswith(_auto_browser_prefix)]
a.binaries = [entry for entry in a.binaries if not entry[0].replace(chr(92), '/').startswith(_auto_browser_prefix)]
pyz = PYZ(a.pure)

# Protect native C++/OpenMP/ONNX/OpenCV/HEIF/FFmpeg binaries from UPX corruption (GAP-A04 / IND-04).
_UPX_EXCLUDE = [
    'vcruntime140.dll',
    'vcruntime140_1.dll',
    'msvcp140.dll',
    'onnxruntime*.dll',
    'onnxruntime*.pyd',
    'ctranslate2*.dll',
    'libiomp5md.dll',
    'dnnl.dll',
    'cv2*.pyd',
    'opencv_*.dll',
    '_sentencepiece*.pyd',
    '_pillow_heif*.pyd',
    '*heif*.dll',
    '*de265*.dll',
    '*aom*.dll',
    'ffmpeg.exe',
    'ffprobe.exe',
    'avcodec*.dll',
    'avformat*.dll',
    'avutil*.dll',
    'swscale*.dll',
    'swresample*.dll',
]

_BUILD_MODE = os.environ.get('IMAGEX_BUILD_MODE', 'onefile').strip().lower()
_VERSION_FILE = os.environ.get('IMAGEX_VERSION_INFO_FILE', '').strip()
_VERSION_ARG = _VERSION_FILE if (_VERSION_FILE and os.path.isfile(_VERSION_FILE)) else None

if _BUILD_MODE == 'onedir':
    exe = EXE(
        pyz,
        a.scripts,
        [],
        exclude_binaries=True,
        name='IMAGEX',
        debug=False,
        bootloader_ignore_signals=False,
        strip=False,
        upx=True,
        upx_exclude=_UPX_EXCLUDE,
        console=False,
        disable_windowed_traceback=False,
        argv_emulation=False,
        target_arch=None,
        codesign_identity=None,
        entitlements_file=None,
        icon='assets/app-icon.ico',
        version=_VERSION_ARG,
    )
    coll = COLLECT(
        exe,
        a.binaries,
        a.datas,
        strip=False,
        upx=True,
        upx_exclude=_UPX_EXCLUDE,
        name='IMAGEX',
    )
else:
    exe = EXE(
        pyz,
        a.scripts,
        a.binaries,
        a.datas,
        [],
        name='IMAGEX',
        debug=False,
        bootloader_ignore_signals=False,
        strip=False,
        upx=True,
        upx_exclude=_UPX_EXCLUDE,
        runtime_tmpdir=None,
        console=False,
        disable_windowed_traceback=False,
        argv_emulation=False,
        target_arch=None,
        codesign_identity=None,
        entitlements_file=None,
        icon='assets/app-icon.ico',
        version=_VERSION_ARG,
    )
