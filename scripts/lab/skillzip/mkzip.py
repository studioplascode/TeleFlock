#!/usr/bin/env python3
"""Writes a zip for the skill-archive lab from a JSON spec on stdin, the way archivers do.

{"out": "/path/x.zip", "entries": [
  {"name": "pdf/", "dir": true},
  {"name": "pdf/SKILL.md", "text": "...", "mode": 420},          # 0644
  {"name": "pdf/scripts/fill.py", "text": "...", "mode": 493},   # 0755
  {"name": "pdf/link", "link": "/etc/passwd"},                    # a symbolic link
  {"name": "../evil.sh", "text": "x"}                             # any name, unchecked
]}

Entries are deflated and carry unix modes (made-by Unix), like `zip` and Python's own
`shutil.make_archive`; Claude's skill-creator `package_skill.py` writes `.skill` files this way.
"""
import json
import sys
import zipfile

spec = json.load(sys.stdin)
with zipfile.ZipFile(spec["out"], "w", compression=zipfile.ZIP_DEFLATED) as z:
    for e in spec["entries"]:
        info = zipfile.ZipInfo(e["name"], date_time=(2026, 12, 16, 12, 0, 0))
        info.create_system = 3
        if e.get("dir"):
            info.external_attr = ((0o040755) << 16) | 0x10
            z.writestr(info, b"")
        elif "link" in e:
            info.external_attr = (0o120777) << 16
            z.writestr(info, e["link"].encode())
        else:
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (0o100000 | e.get("mode", 0o644)) << 16
            z.writestr(info, e["text"].encode())
print(spec["out"])
