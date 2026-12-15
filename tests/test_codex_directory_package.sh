#!/usr/bin/env bash
# Tests for codex/build-directory-package.py: the hook-free OpenAI plugin directory
# package built from codex/orbtile. Builds into a temp folder only.
# Usage: bash tests/test_codex_directory_package.sh

set -u
here=$(cd "$(dirname "$0")/.." && pwd)
builder="$here/codex/build-directory-package.py"

pass=0
fails=0
ok() { pass=$((pass + 1)); }
bad() { fails=$((fails + 1)); echo "FAIL $*"; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# --- 1. Build twice: exit 0 and byte-identical output ---
python3 "$builder" "$tmp/a.zip" >/dev/null && ok || bad "build a exit $?"
python3 "$builder" "$tmp/b.zip" >/dev/null && ok || bad "build b exit $?"
if [ -f "$tmp/a.zip" ] && cmp -s "$tmp/a.zip" "$tmp/b.zip"; then ok; else bad "build is not reproducible"; fi

# --- 2. Usage error and missing output folder fail cleanly ---
python3 "$builder" >/dev/null 2>&1
[ "$?" -eq 2 ] && ok || bad "no-argument run must exit 2"
python3 "$builder" "$tmp/missing/x.zip" >/dev/null 2>&1
[ "$?" -eq 1 ] && [ ! -e "$tmp/missing" ] && ok || bad "missing output folder must exit 1"

# --- 2b. Any argument starting with "-" prints the usage, exits 2 and writes nothing ---
for arg in --help -o; do
    mkdir -p "$tmp/cwd$arg"
    err=$(cd "$tmp/cwd$arg" && python3 "$builder" "$arg" 2>&1 >/dev/null)
    rc=$?
    if [ "$rc" -eq 2 ] && printf '%s\n' "$err" | grep -q '^Usage: ' && [ -z "$(ls -A "$tmp/cwd$arg")" ]; then
        ok
    else
        bad "$arg: rc=$rc err=$err files=$(ls -A "$tmp/cwd$arg")"
    fi
done

# --- 3. The source plugin keeps its hooks for the other install channels ---
[ -f "$here/codex/orbtile/hooks/hooks.json" ] && ok || bad "source codex/orbtile/hooks/hooks.json missing"

# --- 4. Package contents and listing rules ---
if python3 - "$tmp/a.zip" "$here/codex/orbtile" <<'PY'
import json, re, struct, sys, zipfile
zpath, src = sys.argv[1], sys.argv[2]
zf = zipfile.ZipFile(zpath)
names = zf.namelist()
files = [n for n in names if not n.endswith("/")]
errors = []
def check(cond, msg):
    if not cond:
        errors.append(msg)

# Layout: one top-level orbtile/ folder, no hooks, no README, no hook wrapper.
check(all(n.startswith("orbtile/") for n in names), "entry outside orbtile/")
check(not any(re.search(r"(^|/)hooks(/|\.json$|$)", n) for n in names), "hooks entry in zip")
check("orbtile/README.md" not in names, "README.md in zip")
check(not any(n.endswith(".cmd") for n in names), ".cmd hook wrapper in zip")
check(not any(n.split("/")[-1] in (".DS_Store",) or n.split("/")[-1].startswith("._") for n in names), "macOS junk in zip")
for need in ("plugin.json", ".codex-plugin/plugin.json", "mcp.json", ".mcp.json", "LICENSE",
             "assets/icon.png", "dist/server.mjs", "dist/pane.html",
             "skills/orbtile-connect/SKILL.md",
             "skills/orbtile-connect/scripts/orbtile-connect.sh",
             "skills/orbtile-connect/scripts/orbtile-connect.ps1"):
    check("orbtile/" + need in names, f"missing {need}")
sh_info = zf.getinfo("orbtile/skills/orbtile-connect/scripts/orbtile-connect.sh")
check((sh_info.external_attr >> 16) & 0o111, "orbtile-connect.sh lost its exec bit")

def text(rel):
    return zf.read("orbtile/" + rel).decode("utf-8")

root = json.loads(text("plugin.json"))
legacy = json.loads(text(".codex-plugin/plugin.json"))
ext = root["extensions"]["com.openai"]
ri, li = ext["interface"], legacy["interface"]

# No hook declarations anywhere in either manifest.
check("hooks" not in root and "hooks" not in ext and "hooks" not in legacy, "manifest declares hooks")

# Identity and subtitle agree; subtitle fits the 30-character directory limit.
for key in ("name", "version"):
    check(root[key] == legacy[key], f"{key} differs between manifests")
check(root["name"] == "orbtile" and root["version"] == "1.0.0", "name/version changed")
check(ri["shortDescription"] == li["shortDescription"], "subtitle differs between manifests")
sub = ri["shortDescription"]
check(sub == "Live Orbtile pad inside Codex", f"subtitle text {sub!r}")
check(0 < len(sub) <= 30 and "\n" not in sub, f"subtitle length {len(sub)}")

# Directory copy, word for word, in both manifests.
desc = "Embeds the live interactive Orbtile pad in the Codex app over a local connection to the Orbtile app on the same computer."
long_desc = ("Embeds the live interactive Orbtile pad inside the Codex app, over a local connection to the Orbtile app "
             "on the same Mac or Windows PC. It needs the Orbtile app running and sends nothing over the network.")
prompts = ["Open Orbtile", "Check my Orbtile connection"]
for label, m, i in (("root", root, ri), ("legacy", legacy, li)):
    check(m["description"] == desc, f"{label} description")
    check(i["longDescription"] == long_desc, f"{label} longDescription")
    check(i["defaultPrompt"] == prompts, f"{label} defaultPrompt")
    check(i["displayName"] == "Orbtile" and i["category"] == "Developer Tools", f"{label} displayName/category")

# Listing URLs: present, HTTPS, within the final-submission length limit.
want_urls = {
    "websiteURL": "https://orbtile.com",
    "supportURL": "https://orbtile.com/feedback",
    "privacyPolicyURL": "https://orbtile.com/privacy",
    "termsOfServiceURL": "https://orbtile.com/terms",
}
for label, i in (("root", ri), ("legacy", li)):
    for key, url in want_urls.items():
        v = i.get(key)
        check(v == url, f"{label} {key} = {v!r}")
        check(isinstance(v, str) and v.startswith("https://") and len(v) <= 1024, f"{label} {key} not https")

# Icons: ./-prefixed, file in the zip, square PNG 48..4096 px, at most 5 MiB.
for label, i in (("root", ri), ("legacy", li)):
    for key in ("logo", "composerIcon"):
        p = i.get(key)
        if not (isinstance(p, str) and p.startswith("./")):
            errors.append(f"{label} {key} = {p!r}")
            continue
        name = "orbtile/" + p[2:]
        if name not in names:
            errors.append(f"{label} {key} file missing: {p}")
            continue
        data = zf.read(name)
        check(len(data) <= 5 * 1024 * 1024, f"{p} over 5 MiB")
        check(p.lower().endswith(".png") and data[:8] == b"\x89PNG\r\n\x1a\n", f"{p} not a PNG")
        w, h = struct.unpack(">II", data[16:24])
        check(w == h and 48 <= w <= 4096, f"{p} is {w}x{h}")

# Desktop-only local stdio MCP server still declared in both formats.
check(ext.get("requires_local_executor") is True and legacy.get("requires_local_executor") is True,
      "requires_local_executor missing")
mcp = json.loads(text("mcp.json"))["mcpServers"]["orbtile"]
check(mcp.get("type") == "stdio" and mcp.get("command") == "node", "mcp.json orbtile is not stdio/node")
check(any(a.endswith("/dist/server.mjs") for a in mcp.get("args", [])), "mcp.json does not start dist/server.mjs")
check(legacy.get("mcpServers") == "./.mcp.json", "legacy mcpServers does not point at ./.mcp.json")
lmcp = json.loads(text(".mcp.json"))["mcpServers"]["orbtile"]
check(lmcp.get("command") == "node" and any(a.endswith("/dist/server.mjs") for a in lmcp.get("args", [])),
      ".mcp.json orbtile does not start dist/server.mjs")

# The skill only calls scripts that ship in the package.
skill = text("skills/orbtile-connect/SKILL.md")
for ref in re.findall(r"scripts[\\/](orbtile-connect\.\w+)", skill):
    check("orbtile/skills/orbtile-connect/scripts/" + ref in names, f"SKILL.md calls missing {ref}")

# Hook wording. Listing and skill texts: none at all.
for rel in ("plugin.json", ".codex-plugin/plugin.json", "mcp.json", ".mcp.json", "LICENSE",
            "skills/orbtile-connect/SKILL.md"):
    for n, line in enumerate(text(rel).splitlines(), 1):
        if re.search(r"hook", line, re.I):
            errors.append(f"hook wording in {rel}:{n}: {line.strip()}")
# Any other text file outside dist/ and the connect scripts: none at all.
for name in files:
    rel = name[len("orbtile/"):]
    if rel.startswith("dist/") or rel.startswith("skills/orbtile-connect/scripts/") or rel.endswith(".png"):
        continue
    if re.search(r"hook", zf.read(name).decode("utf-8", "replace"), re.I):
        errors.append(f"hook wording in {rel}")
# Connect scripts: the app's own endpoint names stay (hook-endpoint.json, HookHelper),
# but no claim about plugin hooks and no instruction to approve hooks.
for rel in ("skills/orbtile-connect/scripts/orbtile-connect.sh", "skills/orbtile-connect/scripts/orbtile-connect.ps1"):
    for n, line in enumerate(text(rel).splitlines(), 1):
        if re.search(r"plugin hooks|(?<![\w.}-])/hooks(?![\w.])|approve", line, re.I):
            errors.append(f"hook claim in {rel}:{n}: {line.strip()}")
    hits = sum(1 for line in text(rel).splitlines() if re.search(r"hook", line, re.I))
    print(f"REPORT {rel}: {hits} lines mention 'hook' (app endpoint and helper names, comments)")
# dist/ bundles: report, never fail.
for rel in ("dist/server.mjs", "dist/pane.html"):
    t = text(rel)
    ms = [m.start() for m in re.finditer(r"hook", t, re.I)]
    snippets = sorted({t[max(0, s - 30):s + 30].replace("\n", " ") for s in ms})
    print(f"REPORT {rel}: {len(ms)} 'hook' matches")
    for s in snippets[:12]:
        print(f"REPORT   ...{s}...")

# No em-dashes in shipped text (repo rule).
for name in files:
    if not name.endswith(".png") and "—" in zf.read(name).decode("utf-8", "replace"):
        errors.append(f"em-dash in {name}")

for e in errors:
    print("ASSERT", e)
sys.exit(1 if errors else 0)
PY
then ok; else bad "package contents/listing validation failed"; fi

# --- 5. The edited connect script still runs: status works with no plugin hooks ---
mkdir -p "$tmp/x" "$tmp/home/.codex"
(cd "$tmp/x" && unzip -q "$tmp/a.zip")
pkg_sh="$tmp/x/orbtile/skills/orbtile-connect/scripts/orbtile-connect.sh"
sh -n "$pkg_sh" && ok || bad "packaged orbtile-connect.sh has a syntax error"
out=$(env -i PATH="$PATH" TMPDIR="$tmp" HOME="$tmp/home" CODEX_HOME="$tmp/home/.codex" sh "$pkg_sh" codex status 2>&1)
rc=$?
[ "$rc" -eq 0 ] && ok || bad "packaged status exit $rc: $out"
printf '%s\n' "$out" | grep -qx -- "- Desktop integration: not detected" && ok || bad "status line not as expected: $out"
printf '%s\n' "$out" | grep -qi "plugin hooks" && bad "status still mentions plugin hooks: $out" || ok
printf '%s\n' '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"/Users/example/Library/Application Support/Orbtile/bin/orbtile-codex-hook Stop"}]}]}}' > "$tmp/home/.codex/hooks.json"
out=$(env -i PATH="$PATH" TMPDIR="$tmp" HOME="$tmp/home" CODEX_HOME="$tmp/home/.codex" sh "$pkg_sh" codex status 2>&1)
printf '%s\n' "$out" | grep -q -- "^- Desktop integration: active (desktop orbtile-codex-hook in .*hooks.json)$" && ok || bad "active status line not as expected: $out"

# --- 6. Only the status lines differ from the shared connect scripts ---
diff "$here/shared/orbtile-connect.sh" "$pkg_sh" | grep -c '^[<>]' | grep -qx 4 && ok || bad "packaged .sh differs beyond the two status lines"
diff "$here/shared/orbtile-connect.ps1" "$tmp/x/orbtile/skills/orbtile-connect/scripts/orbtile-connect.ps1" | grep -c '^[<>]' | grep -qx 4 && ok || bad "packaged .ps1 differs beyond the two status lines"
cmp -s "$here/codex/orbtile/dist/server.mjs" "$tmp/x/orbtile/dist/server.mjs" && cmp -s "$here/codex/orbtile/dist/pane.html" "$tmp/x/orbtile/dist/pane.html" && ok || bad "dist differs from codex/orbtile/dist"

# --- 7. The package is a function of HEAD, not of the working tree (temporary clone) ---
# The clone lives in its own mktemp folder and is left for the OS to clean up.
clone_parent=$(mktemp -d)
clone="$clone_parent/repo"
# --no-hardlinks: /tmp can be on another device than the checkout.
if git clone -q --local --no-hardlinks "$here" "$clone" 2>/dev/null; then
    ok
    # Test the builder as it is in this working tree.
    cp "$builder" "$clone/codex/build-directory-package.py"
    printf 'stray\n' > "$clone/codex/orbtile/stray.txt"
    ln -s /etc/hostname "$clone/codex/orbtile/assets/host-link"
    printf 'local edit\n' >> "$clone/codex/orbtile/LICENSE"
    python3 "$clone/codex/build-directory-package.py" "$clone_parent/u.zip" >/dev/null 2>&1
    rc=$?
    [ "$rc" -eq 0 ] && ok || bad "clone build with untracked files exit $rc"
    if python3 - "$clone_parent/u.zip" "$(git -C "$clone" show HEAD:codex/orbtile/LICENSE)" <<'PY'
import sys, zipfile
names = zipfile.ZipFile(sys.argv[1]).namelist()
assert "orbtile/stray.txt" not in names, "untracked stray file packed"
assert "orbtile/assets/host-link" not in names, "untracked symlink packed"
lic = zipfile.ZipFile(sys.argv[1]).read("orbtile/LICENSE").decode()
assert lic.rstrip("\n") == sys.argv[2].rstrip("\n"), "LICENSE taken from the working tree, not HEAD"
PY
    then ok; else bad "untracked/modified files reached the zip"; fi
    cmp -s "$clone_parent/u.zip" "$tmp/a.zip" && ok || bad "clone build differs from the HEAD build"

    # A tracked symlink stops the build and writes no zip.
    git -C "$clone" add -f codex/orbtile/assets/host-link
    git -C "$clone" -c user.name=test -c user.email=test@example.invalid commit -q -m "test: tracked symlink"
    err=$(python3 "$clone/codex/build-directory-package.py" "$clone_parent/s.zip" 2>&1 >/dev/null)
    rc=$?
    if [ "$rc" -ne 0 ] && printf '%s\n' "$err" | grep -q "symlink" && [ ! -e "$clone_parent/s.zip" ] \
        && [ -z "$(find "$clone_parent" -maxdepth 1 -name '.orbtile-directory-*')" ]; then
        ok
    else
        bad "tracked symlink: rc=$rc err=$err"
    fi
else
    bad "git clone --local failed"
fi

echo "passed $pass, failed $fails"
[ "$fails" -eq 0 ]
