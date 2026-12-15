#!/usr/bin/env python3
"""Build the OpenAI plugin directory package of codex/orbtile.

The directory rejects plugins that contain lifecycle hooks, so this writes a
hook-free variant of codex/orbtile as a zip with a top-level orbtile/ folder.
The source plugin (and its hooks) stays unchanged for the other install channels.
Files and contents come from git at HEAD (git ls-tree + git cat-file), never from
the working tree: untracked or modified files are not packed, and a tracked
symlink stops the build.

Usage: python3 codex/build-directory-package.py <output.zip>
"""
import json
import os
import stat
import subprocess
import sys
import tempfile
import zipfile
from collections import OrderedDict

ROOT = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(ROOT, "orbtile")
TOP = "orbtile"
USAGE = "Usage: python3 codex/build-directory-package.py <output.zip>"
FIXED_TIME = (2026, 1, 1, 0, 0, 0)

# Paths (relative to codex/orbtile) left out of the directory package.
EXCLUDE = {
    "hooks",  # lifecycle hooks: not allowed in the directory
    "README.md",  # documents the hook install and approval
    "skills/orbtile-connect/scripts/orbtile-connect.cmd",  # only hooks/hooks.json runs it
}

DESCRIPTION = (
    "Embeds the live interactive Orbtile pad in the Codex app over a local "
    "connection to the Orbtile app on the same computer."
)
LONG_DESCRIPTION = (
    "Embeds the live interactive Orbtile pad inside the Codex app, over a local "
    "connection to the Orbtile app on the same Mac or Windows PC. It needs the "
    "Orbtile app running and sends nothing over the network."
)
DEFAULT_PROMPT = ["Open Orbtile", "Check my Orbtile connection"]

# Status lines of the connect scripts that describe the plugin's own hooks.
# Each "before" text must occur exactly once, or the build stops.
SCRIPT_EDITS = {
    "skills/orbtile-connect/scripts/orbtile-connect.sh": [
        (
            '"- Desktop integration: active ($marker in $config_file; plugin hooks stand down to avoid duplicate events)"',
            '"- Desktop integration: active ($marker in $config_file)"',
        ),
        (
            '"- Desktop integration: not detected (plugin hooks active)"',
            '"- Desktop integration: not detected"',
        ),
    ],
    "skills/orbtile-connect/scripts/orbtile-connect.ps1": [
        (
            '"- Desktop integration: active ($marker in $configFile; plugin hooks stand down to avoid duplicate events)"',
            '"- Desktop integration: active ($marker in $configFile)"',
        ),
        (
            "'- Desktop integration: not detected (plugin hooks active)'",
            "'- Desktop integration: not detected'",
        ),
    ],
}


class BuildError(Exception):
    pass


def git(*args):
    try:
        res = subprocess.run(["git", *args], cwd=ROOT, capture_output=True, check=False)
    except OSError as exc:
        raise BuildError(f"cannot run git: {exc}")
    if res.returncode != 0:
        raise BuildError(f"git {' '.join(args)} failed: {res.stderr.decode('utf-8', 'replace').strip()}")
    return res.stdout


def head_tree():
    """Return {path relative to codex/orbtile: (git mode, blob id)} for HEAD."""
    top = git("rev-parse", "--show-toplevel").decode("utf-8").strip()
    prefix = os.path.relpath(SRC, top).replace(os.sep, "/") + "/"
    out = git("ls-tree", "-r", "-z", "--full-tree", "HEAD", "--", prefix)
    tree = {}
    for record in out.split(b"\0"):
        if not record:
            continue
        meta, path = record.split(b"\t", 1)
        mode, kind, blob = meta.decode("ascii").split(" ")
        path = path.decode("utf-8")
        rel = path[len(prefix):]
        if mode == "120000":
            raise BuildError(f"refusing to package a symlink tracked in git: {path}")
        if kind != "blob" or mode not in ("100644", "100755"):
            raise BuildError(f"refusing to package {path}: git mode {mode} ({kind})")
        tree[rel] = (mode, blob)
    if not tree:
        raise BuildError(f"no files tracked under {prefix} at HEAD")
    return tree


def blob_bytes(tree, rel):
    if rel not in tree:
        raise BuildError(f"source file not tracked at HEAD: {rel}")
    return git("cat-file", "blob", tree[rel][1])


def load_json(tree, rel):
    return json.loads(blob_bytes(tree, rel).decode("utf-8"), object_pairs_hook=OrderedDict)


def dump_json(data):
    return (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def directory_manifests(tree):
    root = load_json(tree, "plugin.json")
    root["description"] = DESCRIPTION
    iface = root["extensions"]["com.openai"]["interface"]
    iface["longDescription"] = LONG_DESCRIPTION
    iface["defaultPrompt"] = list(DEFAULT_PROMPT)

    legacy = load_json(tree, ".codex-plugin/plugin.json")
    legacy["description"] = DESCRIPTION
    legacy["keywords"] = [k for k in legacy.get("keywords", []) if "hook" not in k.lower()]
    legacy["interface"]["longDescription"] = LONG_DESCRIPTION
    legacy["interface"]["defaultPrompt"] = list(DEFAULT_PROMPT)

    for name, data in (("plugin.json", root), (".codex-plugin/plugin.json", legacy)):
        if "hooks" in data or "hooks" in data.get("extensions", {}).get("com.openai", {}):
            raise BuildError(f"{name} declares hooks")
    return {"plugin.json": dump_json(root), ".codex-plugin/plugin.json": dump_json(legacy)}


def edited_script(tree, rel):
    text = blob_bytes(tree, rel).decode("utf-8")
    for before, after in SCRIPT_EDITS[rel]:
        count = text.count(before)
        if count != 1:
            raise BuildError(f"{rel}: expected 1 occurrence of {before!r}, found {count}")
        text = text.replace(before, after)
    return text.encode("utf-8")


def excluded(rel):
    parts = rel.split("/")
    if parts[-1] == ".DS_Store" or parts[-1].startswith("._"):
        return True
    return any("/".join(parts[: i + 1]) in EXCLUDE for i in range(len(parts)))


def collect():
    """Return sorted (relative path, is_dir, bytes or None, mode) entries from HEAD."""
    tree = head_tree()
    overrides = directory_manifests(tree)
    for rel in SCRIPT_EDITS:
        overrides[rel] = edited_script(tree, rel)
    entries = []
    dirs = set()
    for rel in sorted(tree):
        if excluded(rel):
            continue
        mode = 0o755 if tree[rel][0] == "100755" else 0o644
        data = overrides.pop(rel) if rel in overrides else blob_bytes(tree, rel)
        entries.append((rel, False, data, mode))
        parts = rel.split("/")[:-1]
        dirs.update("/".join(parts[: i + 1]) for i in range(len(parts)))
    if overrides:
        raise BuildError(f"source files missing: {sorted(overrides)}")
    entries.extend((d, True, None, 0o755) for d in dirs)
    return sorted(entries, key=lambda e: e[0])


def write_zip(out_path, entries):
    out_dir = os.path.dirname(os.path.abspath(out_path))
    if not os.path.isdir(out_dir):
        raise BuildError(f"output folder does not exist: {out_dir}")
    fd, tmp = tempfile.mkstemp(prefix=".orbtile-directory-", suffix=".zip", dir=out_dir)
    os.close(fd)
    try:
        with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zf:
            top = zipfile.ZipInfo(TOP + "/", FIXED_TIME)
            top.external_attr = (stat.S_IFDIR | 0o755) << 16 | 0x10
            zf.writestr(top, b"")
            for rel, is_dir, data, mode in entries:
                if is_dir:
                    info = zipfile.ZipInfo(f"{TOP}/{rel}/", FIXED_TIME)
                    info.external_attr = (stat.S_IFDIR | mode) << 16 | 0x10
                    zf.writestr(info, b"")
                else:
                    info = zipfile.ZipInfo(f"{TOP}/{rel}", FIXED_TIME)
                    info.external_attr = (stat.S_IFREG | mode) << 16
                    info.compress_type = zipfile.ZIP_DEFLATED
                    zf.writestr(info, data)
        os.replace(tmp, out_path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def main(argv):
    if len(argv) != 2 or argv[1].startswith("-"):
        print(USAGE, file=sys.stderr)
        return 2
    try:
        entries = collect()
        write_zip(argv[1], entries)
    except (BuildError, OSError, KeyError, ValueError) as exc:
        print(f"build-directory-package: {exc}", file=sys.stderr)
        return 1
    files = sum(1 for e in entries if not e[1])
    print(f"Wrote {argv[1]} ({files} files under {TOP}/)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
