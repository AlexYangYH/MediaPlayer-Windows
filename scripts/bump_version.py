# 把项目里的版本号统一改成指定版本（由 GitHub Actions 在每次构建时调用）
# 用法：python scripts/bump_version.py 1.0.1
import io
import json
import os
import re
import sys

root = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
ver = sys.argv[1].lstrip("v")
m = re.match(r"^(\d+)\.(\d+)\.(\d+)$", ver)
if not m:
    raise SystemExit("bad version: " + ver)
major, minor, patch = (int(x) for x in m.groups())


def edit(rel, fn):
    p = os.path.join(root, rel)
    with io.open(p, "r", encoding="utf-8", newline="") as f:
        s = f.read()
    s2 = fn(s)
    if s2 != s:
        with io.open(p, "w", encoding="utf-8", newline="") as f:
            f.write(s2)
        print("  updated", rel)


# config.go: AppVersion = "1.0.0"
edit("config.go", lambda s: re.sub(r'(AppVersion\s*=\s*)"[^"]*"', r'\g<1>"%s"' % ver, s, count=1))

# versioninfo.json
vi_path = os.path.join(root, "versioninfo.json")
with io.open(vi_path, "r", encoding="utf-8") as f:
    vi = json.load(f)
ffi = vi["FixedFileInfo"]
for k in ("FileVersion", "ProductVersion"):
    ffi[k] = {"Major": major, "Minor": minor, "Patch": patch, "Build": 0}
sfi = vi["StringFileInfo"]
sfi["FileVersion"] = ver
sfi["ProductVersion"] = ver
with io.open(vi_path, "w", encoding="utf-8") as f:
    json.dump(vi, f, ensure_ascii=False, indent=2)
    f.write("\n")
print("  updated versioninfo.json")

# scripts/build-win.sh: VERSION="v1.0.0"
edit("scripts/build-win.sh", lambda s: re.sub(r'^VERSION="[^"]*"', 'VERSION="v%s"' % ver, s, count=1, flags=re.M))

# web/host.js: APP_VERSION_CODE = 100  (major*10000 + minor*100 + patch)
code = major * 10000 + minor * 100 + patch
edit("web/host.js", lambda s: re.sub(r'(APP_VERSION_CODE\s*=\s*)\d+', r'\g<1>%d' % code, s, count=1))

print("bumped to", ver, "code", code)
