#!/usr/bin/env bash
# Build an audit candidate, not an approved distribution.
set -euo pipefail
umask 022
root="$(cd "$(dirname "$0")/../.." && pwd)"
out="$(realpath -m "${1:?output directory required}")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
prefix="$work/prefix"
mkdir -p "$prefix" "$out/media" "$out/source" "$out/evidence"
pins="$root/.github/scripts/controlled-media-sources.json"
cp "$pins" "$out/source/"
cp "$0" "$out/source/build-controlled-media.sh"
for name in ffmpeg x264 x265; do
  url="$(jq -er --arg n "$name" '.sources[$n].url' "$pins")"
  commit="$(jq -er --arg n "$name" '.sources[$n].commit' "$pins")"
  [[ "$url" =~ ^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\.git$ && "$commit" =~ ^[a-f0-9]{40}$ ]]
  git init -q "$work/$name"
  git -C "$work/$name" fetch --no-tags --depth=1 "$url" "$commit"
  git -C "$work/$name" checkout -q --detach FETCH_HEAD
  [[ "$(git -C "$work/$name" rev-parse HEAD)" == "$commit" ]]
  # No submodule or dynamically fetched dependency may be silently omitted.
  if git -C "$work/$name" ls-tree -r HEAD | grep -q '^160000 '; then
    echo "Unexpected submodule in $name; source audit required" >&2; exit 1
  fi
  git -C "$work/$name" archive --format=tar --prefix="$name/" HEAD | gzip -n > "$out/source/$name-$commit.tar.gz"
done
export SOURCE_DATE_EPOCH="$(git -C "$work/ffmpeg" show -s --format=%ct HEAD)"
export LC_ALL=C TZ=UTC
triple=x86_64-w64-mingw32
jobs="${BUILD_JOBS:-4}"
export CC="$triple-gcc-posix" CXX="$triple-g++-posix" AR="$triple-gcc-ar" RANLIB="$triple-gcc-ranlib" NM="$triple-gcc-nm"
export PKG_CONFIG_PATH="" PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig"
"$CC" --version > "$out/evidence/compiler.txt"
dpkg-query -W -f='${Package}\t${Version}\t${source:Package}\t${source:Version}\n' \
  gcc-mingw-w64-x86-64-posix gcc-mingw-w64-x86-64-posix-runtime g++-mingw-w64-x86-64-posix \
  mingw-w64-x86-64-dev mingw-w64-common binutils-mingw-w64-x86-64 nasm cmake make pkg-config \
  > "$out/evidence/toolchain.tsv"
# Build x264 with the same immutable source revision as the audited upstream,
# with no optional input libraries or codecs.
(
  cd "$work/x264"
  ./configure --host="$triple" --cross-prefix="$triple-" --prefix="$prefix" \
    --enable-static --disable-cli --disable-opencl --disable-avs --disable-lavf --disable-swscale --disable-ffms --disable-gpac
  make -j"$jobs"
  make install
)
# Build all three x265 bit depths into one static archive. The 10-bit encoder
# is required by the native HEVC fixture; 8-bit and 12-bit remain available.
cat > "$work/toolchain.cmake" <<EOF
set(CMAKE_SYSTEM_NAME Windows)
set(CMAKE_SYSTEM_PROCESSOR x86_64)
set(CMAKE_C_COMPILER $CC)
set(CMAKE_CXX_COMPILER $CXX)
set(CMAKE_RC_COMPILER $triple-windres)
set(CMAKE_AR $AR)
set(CMAKE_RANLIB $RANLIB)
set(CMAKE_FIND_ROOT_PATH $prefix /usr/$triple)
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
EOF
cp "$work/toolchain.cmake" "$out/source/"
common=(-G Ninja -DCMAKE_TOOLCHAIN_FILE="$work/toolchain.cmake" -DCMAKE_INSTALL_PREFIX="$prefix"
  -DCMAKE_BUILD_TYPE=Release -DENABLE_SHARED=OFF -DENABLE_CLI=OFF -DENABLE_ALPHA=ON
  -DCMAKE_ASM_NASM_FLAGS=-w-macro-params-legacy)
# Record the upstream compatibility patch as a real diff.
sed -i '1i#include <cstdint>' "$work/x265/source/dynamicHDR10/json11/json11.cpp"
git -C "$work/x265" diff > "$out/source/x265.patch"
for depth in 10 12; do
  more=()
  if [[ $depth == 12 ]]; then more+=(-DMAIN12=ON); fi
  cmake "${common[@]}" -DHIGH_BIT_DEPTH=ON -DEXPORT_C_API=OFF -DENABLE_HDR10_PLUS=ON "${more[@]}" -S "$work/x265/source" -B "$work/x265-$depth"
  cmake --build "$work/x265-$depth" --parallel "$jobs"
done
mkdir "$work/x265-8"
cp "$work/x265-10/libx265.a" "$work/x265-8/libx265_main10.a"
cp "$work/x265-12/libx265.a" "$work/x265-8/libx265_main12.a"
cmake "${common[@]}" -DEXTRA_LIB="x265_main10.a;x265_main12.a" -DEXTRA_LINK_FLAGS=-L. \
  -DLINKED_10BIT=ON -DLINKED_12BIT=ON -S "$work/x265/source" -B "$work/x265-8"
cmake --build "$work/x265-8" --parallel "$jobs"
(
  cd "$work/x265-8"
  mv libx265.a libx265_main.a
  "$AR" -M <<'EOF'
CREATE libx265.a
ADDLIB libx265_main.a
ADDLIB libx265_main10.a
ADDLIB libx265_main12.a
SAVE
END
EOF
  cmake --install .
)
# x265 cross builds may omit pkg-config metadata; generate it from the installed header.
mkdir -p "$prefix/lib/pkgconfig"
version="$(sed -n 's/^#define X265_VERSION "[^"]*".*/&/p' "$prefix/include/x265_config.h" | head -1 | cut -d '"' -f2)"
# FFmpeg checks the x265 API build number separately in the header.
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+ ]]; then
  version="$(sed -n 's/^#define X265_BUILD[[:space:]]*\([0-9]*\).*/\1/p' "$prefix/include/x265_config.h" | head -1)"
fi
[[ -n "$version" ]]
cat > "$prefix/lib/pkgconfig/x265.pc" <<EOF
prefix=$prefix
libdir=\${prefix}/lib
includedir=\${prefix}/include
Name: x265
Description: Controlled static x265 encoder
Version: $version
Libs: -L\${libdir} -lx265
Libs.private: -lstdc++ -lwinpthread
Cflags: -I\${includedir}
EOF
pkg-config --static --cflags --libs x265 | tee "$out/evidence/x265-pkg-config.txt"
# Use FFmpeg native decoders, muxers, protocols and filters; external autodetection
# is disabled to prevent ambient libraries from entering the static binary.
(
  cd "$work/ffmpeg"
  trap '[[ ! -f ffbuild/config.log ]] || cp ffbuild/config.log "$out/evidence/ffmpeg-config.log"' EXIT
  ./configure --prefix="$prefix" --arch=x86_64 --target-os=mingw32 --enable-cross-compile \
    --cross-prefix="$triple-" --cc="$CC" --cxx="$CXX" --ar="$AR" --ranlib="$RANLIB" --nm="$NM" \
    --pkg-config=pkg-config --pkg-config-flags=--static --disable-autodetect --enable-gpl --enable-version3 \
    --enable-static --disable-shared --disable-ffplay --disable-doc --disable-debug \
    --enable-libx264 --enable-libx265 --enable-schannel --enable-d3d11va --enable-dxva2 \
    --extra-cflags="-I$prefix/include" --extra-ldflags="-L$prefix/lib -static -static-libgcc -static-libstdc++" \
    --extra-libs="-lstdc++ -lwinpthread" --extra-version=nodecast-controlled
  cp ffbuild/config.log "$out/evidence/ffmpeg-config.log"
  cp ffbuild/config.mak "$out/evidence/ffmpeg-config.mak"
  make -j"$jobs" ffmpeg.exe ffprobe.exe
  cp ffmpeg.exe ffprobe.exe "$out/media/"
)
for name in ffmpeg ffprobe; do
  "$triple-objdump" -p "$out/media/$name.exe" | grep 'DLL Name:' > "$out/evidence/$name-imports.txt"
done
# Preserve runtime package copyright and source-version evidence for review.
mkdir -p "$out/evidence/runtime-licenses"
for package in gcc-mingw-w64-x86-64-posix-runtime mingw-w64-x86-64-dev mingw-w64-common; do
  test -s "/usr/share/doc/$package/copyright"
  cp -L "/usr/share/doc/$package/copyright" "$out/evidence/runtime-licenses/$package.txt"
done
for library in libgcc.a libstdc++.a libwinpthread.a; do
  archive="$("$CXX" -print-file-name="$library")"
  test -f "$archive"
  printf '%s\n' "$archive" >> "$out/evidence/runtime-archives.txt"
  sha256sum "$archive" >> "$out/evidence/runtime-archives.sha256"
done
cp "$work/ffmpeg/COPYING.GPLv3" "$out/media/LICENSE.txt"
cp "$work/ffmpeg/LICENSE.md" "$out/media/FFmpeg-LICENSE.md"
cp "$work/x264/COPYING" "$out/media/x264-COPYING.txt"
cp "$work/x265/COPYING" "$out/media/x265-COPYING.txt"
(cd "$out/media"; sha256sum *.exe > ../evidence/binaries.sha256)
(cd "$out/source"; sha256sum * > ../evidence/source.sha256)
echo 'Controlled candidate compiled; not approved for release.'
