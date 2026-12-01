#!/usr/bin/env bash
# Run in an MSYS2 MINGW64 shell with gcc, make, and nasm installed.
set -euo pipefail

version=9.0.2
archive="ffmpeg-$version.tar.xz"
sha=8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e
recipe="$(realpath "${BASH_SOURCE[0]}")"
out="$(realpath -m "${1:?Pass an empty staging directory}")"
mkdir -p "$out"
cd "$out"
curl --fail --location --silent --show-error --retry 3 --max-time 120 \
    "https://ffmpeg.org/releases/$archive" --output "$archive"
printf '%s  %s\n' "$sha" "$archive" | sha256sum -c -
tar -xf "$archive"
cd "ffmpeg-$version"
# Build only the CLI probe. Retain native formats and decoders, but do not
# auto-link optional third-party packages from the runner.
./configure --cc=gcc --disable-autodetect --disable-gpl --disable-nonfree \
    --disable-shared --enable-static --extra-ldflags=-static --disable-pthreads \
    --disable-ffmpeg --disable-ffplay \
    --disable-doc --disable-debug --disable-encoders
make -j "$(nproc)" ffprobe.exe
./ffprobe.exe -version
mkdir -p "$out/runtime" "$out/source-distribution"
cp ffprobe.exe "$out/runtime/ffprobe.exe"
cp COPYING.LGPLv2.1 "$out/runtime/LICENSE"
{
    printf 'FFprobe from FFmpeg %s, separately executed, LGPL 2.1 or later.\n' "$version"
    printf 'Corresponding source and build script: FFprobe-Source.zip, in the same ImageX release.\n'
    ./ffprobe.exe -buildconf 2>&1
} > "$out/runtime/NOTICE.txt"
cp "$out/$archive" "$recipe" "$out/runtime/LICENSE" "$out/runtime/NOTICE.txt" "$out/source-distribution/"
