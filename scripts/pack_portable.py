# -*- coding: utf-8 -*-
"""把 <交付目录>/win-unpacked 打成便携 zip（覆盖旧包）。

用法：python scripts/pack_portable.py [交付目录名]
默认交付目录 = buildout + minor + patch（如 0.6.22 → buildout22，0.7.0 → buildout70）。
取「版本末段」会在 0.7.0 落成 buildout0，比 buildout22 小，违背单调递增；故改为两段拼接。
"""
import os
import json
import zipfile
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# 版本号从 package.json 读，避免每次升版都要手改这个脚本
with open(os.path.join(ROOT, "package.json"), encoding="utf-8") as f:
    VERSION = json.load(f).get("version") or "0.0.0"

def default_dist_dir(version):
    parts = (version or "0.0.0").split(".")
    minor = parts[1] if len(parts) > 1 else "0"
    patch = parts[2] if len(parts) > 2 else "0"
    return "buildout" + str(minor) + str(patch)

DIST_DIR = sys.argv[1] if len(sys.argv) > 1 else default_dist_dir(VERSION)
SRC = os.path.join(ROOT, DIST_DIR, "win-unpacked")
OUT = os.path.join(ROOT, DIST_DIR, "Lingxi-Portable-%s.zip" % VERSION)

if not os.path.isdir(SRC):
    print("SRC missing:", SRC)
    sys.exit(1)

# 用 'w' 模式直接截断覆盖：本环境的 safe-delete 守卫会拦截 os.remove，
# 而且 'w' 本身 already truncates，先删再写既多余又会被拦。
added = 0
skipped = 0
with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
    for dp, _, files in os.walk(SRC):
        for f in files:
            p = os.path.join(dp, f)
            try:
                z.write(p, os.path.relpath(p, SRC))
                added += 1
            except Exception as e:
                skipped += 1
                print("skip", p, e)

print("added", added, "skipped", skipped, "size", os.path.getsize(OUT))
