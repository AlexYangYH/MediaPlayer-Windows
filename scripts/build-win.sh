#!/usr/bin/env bash
# 交叉编译 Windows x64 可执行文件并打包 zip（Linux / macOS 上即可运行，无需 wine / CGO）。
# 用法：./scripts/build-win.sh
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT=$(pwd)
APP_NAME="MediaPlayer"
VERSION="v1.0.17"
PKG_DIR="MediaPlayer"   # 程序文件夹名：MediaPlayer（不带版本/平台后缀）

# mpv.exe：默认复用 Electron 版随包的官方 Windows 构建，可用 MPV_EXE 覆盖
MPV_EXE="${MPV_EXE:-$ROOT/../mediaplayer-windows/resources/mpv/mpv.exe}"
if [ ! -f "$MPV_EXE" ]; then
  echo "找不到 mpv.exe：$MPV_EXE（可通过环境变量 MPV_EXE 指定）" >&2
  exit 1
fi
MPV_EXE=$(cd "$(dirname "$MPV_EXE")" && pwd)/$(basename "$MPV_EXE")

# 1) 图标 + manifest + 版本信息资源（用 goversioninfo 生成 versioninfo_windows_amd64.syso）
#    版本信息里的 ProductName / FileDescription = "MediaPlayer"，任务栏悬停提示、资源管理器属性、
#    文件“详细信息”里显示的都是 MediaPlayer（而不是可执行文件名/小写名）。
GVI=$(command -v goversioninfo || true)
[ -z "$GVI" ] && GVI="$(go env GOPATH)/bin/goversioninfo"
if [ ! -x "$GVI" ]; then
  echo "未找到 goversioninfo，正在安装 github.com/josephspurrier/goversioninfo@latest ..."
  go install github.com/josephspurrier/goversioninfo/cmd/goversioninfo@latest
  GVI="$(go env GOPATH)/bin/goversioninfo"
fi
rm -f rsrc_windows_amd64.syso resource_windows_*.syso versioninfo_windows_amd64.syso
"$GVI" -64 -icon assets/icon.ico -manifest assets/app.manifest -platform-specific versioninfo.json >/dev/null
mv resource_windows_amd64.syso versioninfo_windows_amd64.syso
rm -f resource_windows_386.syso resource_windows_arm.syso resource_windows_arm64.syso

# 2) 编译 exe（GUI 子系统，无控制台窗口）
mkdir -p build/stage "$ROOT/dist"
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-H windowsgui -s -w" -o build/MediaPlayer.exe .
ls -la build/MediaPlayer.exe

# 3) 组装目录
rm -rf "build/$PKG_DIR"
mkdir -p "build/$PKG_DIR/resources/mpv"
cp build/MediaPlayer.exe "build/$PKG_DIR/$APP_NAME.exe"
cp "$MPV_EXE" "build/$PKG_DIR/resources/mpv/mpv.exe"
cp README.md "build/$PKG_DIR/README.md"
[ -f "$ROOT/../mediaplayer-windows/LICENSE" ] && cp "$ROOT/../mediaplayer-windows/LICENSE" "build/$PKG_DIR/LICENSE"

# 4) 打包 zip（deflate，尽量接近 max；大文件用多线程并发压缩）
python3 - "$ROOT" "$PKG_DIR" "$VERSION" <<'PY'
import os, sys, zipfile
root, pkg, ver = sys.argv[1], sys.argv[2], sys.argv[3]
stage = os.path.join(root, "build", pkg)
out = os.path.join(root, "dist", pkg + "." + ver + ".zip")
os.makedirs(os.path.dirname(out), exist_ok=True)
if os.path.exists(out):
    os.remove(out)
files = []
for dp, _, fns in os.walk(stage):
    for fn in fns:
        full = os.path.join(dp, fn)
        files.append((full, os.path.relpath(full, stage).replace(os.sep, "/")))
total = sum(os.path.getsize(f) for f, _ in files)
done = 0
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for full, rel in files:
        print("  + %-36s %8.1f MB" % (pkg + "/" + rel, os.path.getsize(full) / 1e6), flush=True)
        z.write(full, pkg + "/" + rel)
        done += os.path.getsize(full)
print("zip: %.1f MB (原始 %.1f MB)" % (os.path.getsize(out) / 1e6, total / 1e6))
PY