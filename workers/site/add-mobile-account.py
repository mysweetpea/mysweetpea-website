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
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" '
    'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">'
    '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6.5 8-6.5s8 2.5 8 6.5"/></svg>'
    '<span>Account</span></a>\n    '
)

changed = skipped = 0
for path in sorted(glob.glob("*.html")):
    src = open(path, encoding="utf-8").read()
    if "nav-dash-m" in src:
        skipped += 1
        continue
    if src.count(ANCHOR) != 1:
        print(f"!! {path}: expected 1 nav-toggle, found {src.count(ANCHOR)} — skipped", file=sys.stderr)
        continue
    open(path, "w", encoding="utf-8").write(src.replace(ANCHOR, CHIP + ANCHOR, 1))
    changed += 1

print(f"inserted into {changed} page(s), already present in {skipped}")

# Every page must end up with exactly one chip, or the header silently loses it.
missing = [p for p in sorted(glob.glob("*.html")) if "nav-dash-m" not in open(p, encoding="utf-8").read()]
dup = [p for p in sorted(glob.glob("*.html"))
       if open(p, encoding="utf-8").read().count("nav-dash-m") != 1]
assert not missing, f"pages without the chip: {missing}"
assert not dup, f"pages with != 1 chip: {dup}"
print("PASS every page has exactly one mobile account chip")
