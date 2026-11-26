#!/bin/sh
# 重新生成 VideoTimeOverlay 本地测试台的视频素材。
# 产物不入库（见 .gitignore），克隆仓库后跑一次即可。
#
# 依赖：ffmpeg（带 lavfi 的 testsrc）
# 用法：sh tests/fixtures/make-media.sh

set -eu

DIR="$(cd "$(dirname "$0")" && pwd)/media"
mkdir -p "$DIR"

gen() {
    ffmpeg -y -loglevel error \
        -f lavfi -i "testsrc=size=${1}x${2}:rate=25:duration=${4}" \
        -c:v libx264 -pix_fmt yuv420p -movflags +faststart -crf 34 -preset veryfast \
        "${DIR}/${3}"
    echo "generated ${3} (${1}x${2}, ${4}s)"
}

gen 1280 720 sample-16x9.mp4 30
gen 1680 720 sample-21x9.mp4 30
gen 160 90 sample-tiny.mp4 20
