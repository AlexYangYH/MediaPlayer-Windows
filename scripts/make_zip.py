# 把 build/MediaPlayer 目录打成 dist/MediaPlayer.<版本>.zip（根目录固定为 MediaPlayer/）
# 用法：python scripts/make_zip.py [项目根目录] [版本号，如 v1.0.9]
import os
import sys
import zipfile

root = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
stage = os.path.join(root, "build", "MediaPlayer")
ver = (sys.argv[2] if len(sys.argv) > 2 else "").strip().lstrip("Vv")
zip_name = ("MediaPlayer.v" + ver if ver else "MediaPlayer") + ".zip"
out = os.path.join(root, "dist", zip_name)
if not os.path.isdir(stage):
    raise SystemExit("stage dir not found: " + stage)
os.makedirs(os.path.dirname(out), exist_ok=True)
if os.path.exists(out):
    os.remove(out)
files = []
for dp, _, fns in os.walk(stage):
    for fn in fns:
        full = os.path.join(dp, fn)
        files.append((full, os.path.relpath(full, stage).replace(os.sep, "/")))
files.sort(key=lambda x: x[1])
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for full, rel in files:
        print("  + MediaPlayer/%-36s %8.2f MB" % (rel, os.path.getsize(full) / 1e6))
        z.write(full, "MediaPlayer/" + rel)
print("zip: %.1f MB -> %s" % (os.path.getsize(out) / 1e6, out))
