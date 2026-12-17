"""Insert a persistent mobile dashboard button into every site page.

The only mobile path to the dashboard was `#mn-menu .mn-foot .mn-signin` — a dim
11.5px text link squeezed into the bottom bar of the drawer. Members could not
find it. This adds a header-level account pill (mobile only) that needs no menu,
and is idempotent + safe to re-run.

Run from workers/site:  python3 add-mobile-account.py
"""
import glob
import re
import sys

ANCHOR = '<button class="nav-toggle"'
CHIP = (
    '<a href="https://dashboard.mysweetpea.cc" class="nav-dash-m" data-msp-dash="1" '
    'aria-label="Open your dashboard">'
    '<img class="nav-dash-avatar" alt="" width="22" height="22" hidden '
    'style="width:22px;height:22px;border-radius:50%;object-fit:cover;display:none">'
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" '
    'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">'
    '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6.5 8-6.5s8 2.5 8 6.5"/></svg>'
    '<span>Account</span></a>\n    '
)

# Unique to the inserted chip: bare `data-msp-dash="1"` is also on the desktop
# account chip and the drawer sign-in, and bare `.nav-dash-m` could appear in a
# style block — the pair only exists on this element.
MARK = 'class="nav-dash-m" data-msp-dash="1"'

pages = sorted(glob.glob("*.html"))
# A relative glob from the wrong cwd yields nothing, and the checks below would
# then pass having done nothing at all.
if not pages:
    sys.exit("FAIL: no *.html in the current directory — run from workers/site")

changed = skipped = failed = 0
for path in pages:
    src = open(path, encoding="utf-8").read()
    if MARK in src:
        if 'nav-dash-avatar' in src:
            skipped += 1
            continue
        # upgrade an older chip (no avatar img) by inserting the img after the <a ...>
        m = re.search(r'(<a href="https://dashboard\.mysweetpea\.cc" class="nav-dash-m"[^>]*>)', src)
        if not m:
            print(f"!! {path}: existing chip anchor not found — FAILED", file=sys.stderr)
            failed += 1
            continue
        img = ('<img class="nav-dash-avatar" alt="" width="22" height="22" hidden '
               'style="width:22px;height:22px;border-radius:50%;object-fit:cover;display:none">')
        src = src[:m.end()] + img + src[m.end():]
        open(path, "w", encoding="utf-8").write(src)
        changed += 1
        continue
    if src.count(ANCHOR) != 1:
        print(f"!! {path}: expected 1 nav-toggle, found {src.count(ANCHOR)} — FAILED", file=sys.stderr)
        failed += 1
        continue
    open(path, "w", encoding="utf-8").write(src.replace(ANCHOR, CHIP + ANCHOR, 1))
    changed += 1

print(f"inserted into {changed} page(s), already present in {skipped}, failed {failed}")

# Every page must end up with exactly one chip, or the header silently loses it.
missing = [p for p in pages if MARK not in open(p, encoding="utf-8").read()]
dup = [p for p in pages if open(p, encoding="utf-8").read().count(MARK) != 1]
# `assert` is compiled away under python -O, which would turn this whole
# verification into a no-op that still prints PASS.
if missing or dup or failed or changed + skipped != len(pages):
    if missing:
        print(f"FAIL pages without the chip: {missing}", file=sys.stderr)
    if dup:
        print(f"FAIL pages with != 1 chip: {dup}", file=sys.stderr)
    sys.exit(1)
print(f"PASS all {len(pages)} pages have exactly one mobile account chip")
