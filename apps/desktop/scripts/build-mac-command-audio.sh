#!/bin/bash
set -euo pipefail
out=${BIN_DIR:?}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fetch() {
  curl --fail --location --silent --show-error --retry 3 "$1" -o "$tmp/$2"
  echo "$3  $tmp/$2" | shasum -a 256 -c -
}
fetch https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/tags/v1.8.3 source.tar.gz 870ba21409cdf66697dc4db15ebdb13bc67037d76c7cc63756c81471d8f1731a
fetch https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin command-model.bin ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb
fetch https://raw.githubusercontent.com/openai/whisper/v20250625/LICENSE whisper-LICENSE b5d65a59060e68c4ff940e1eddfa6f94b2d68fdf58ed7f4dd57721c997e35e9d
mkdir "$tmp/src"
tar -xzf "$tmp/source.tar.gz" --strip-components=1 -C "$tmp/src"
for arch in arm64 x64; do
  cpu=$arch
  if [ "$arch" = x64 ]; then cpu=x86_64; fi
  cmake -S "$tmp/src" -B "$tmp/$arch" -DCMAKE_OSX_ARCHITECTURES="$cpu" -DCMAKE_OSX_DEPLOYMENT_TARGET=13.0 \
    -DCMAKE_BUILD_TYPE=Release -DGGML_NATIVE=OFF -DGGML_METAL=OFF -DGGML_ACCELERATE=ON \
    -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON
  cmake --build "$tmp/$arch" --target whisper-cli -j 4
  install -m 755 "$tmp/$arch/bin/whisper-cli" "$out/$arch/doug-whisper"
  cp "$tmp/command-model.bin" "$tmp/whisper-LICENSE" "$out/$arch/"
  cp "$tmp/src/LICENSE" "$out/$arch/whisper.cpp-LICENSE"
done
