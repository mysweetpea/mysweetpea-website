# MySweetPea Website

The public face of **MySweetPea** — a privacy-first, self-hosted, community-funded
service platform. This repo contains the marketing and signup site: plain
HTML/CSS/JS with no framework and no build step, served as static files through
a Cloudflare Worker — plus the members' dashboard Worker and a small email
auto-reply Worker.

**Live:** https://mysweetpea.cc · **Status:** https://status.mysweetpea.cc
**Infrastructure:** https://github.com/mysweetpea/mysweetpea-homelab
**Self-host the stack:** [mysweetpea-homelab/installer](https://github.com/mysweetpea/mysweetpea-homelab/tree/main/installer)

---

## What is this?

MySweetPea is a small community platform: self-hosted alternatives to everyday
cloud services (password manager, media, files, photos, notes, AI chat, private
search, private chat), funded by one-time contributions instead of
subscriptions or ads.

This repository holds the **website** — landing page, service catalog, pricing,
signup + invite flow, status page, and support pages. The actual services run
on a separate Kubernetes cluster managed in
[mysweetpea-homelab](https://github.com/mysweetpea/mysweetpea-homelab) (which includes a
[self-hosting installer](https://github.com/mysweetpea/mysweetpea-homelab/tree/main/installer)
if you want to run the stack yourself).

---

## Why this architecture?

The site is deliberately boring in the best way:

- **No framework, no build step** — plain HTML/CSS/JS. Pages are fast, the
  bundle is tiny, and there is no toolchain to maintain or break.
- **Static-first** — static assets served by a Cloudflare Worker. Dynamic
  features (form submissions, invite-code validation, live status) are handled
  by webhooks to an n8n automation backend, not server code in this repo.
- **Security by construction** — a strict Content-Security-Policy with
  build-time script hashes, hardened headers on every response, and no
  third-party scripts or trackers. The one exception is Cloudflare Turnstile on
  the public forms.
- **Hardened edge** — the site Worker gates every request by geography
  (US-NJ / US-MD / US-NY / CA-ON) and refuses hosting/VPS ASNs; `/.well-known/*`
  stays reachable so Matrix federation keeps working.

The result: a site that is fast, cheap to run, easy to audit, and hard to break.

---

## Repo layout

```
workers/
├── site/                  # The website (Cloudflare Worker + static assets)
│   ├── index.html         # Landing page
│   ├── services.html      # Live service catalog
│   ├── pricing.html       # Tiers, services grid, per-service modals, FAQ
│   ├── form.html          # Get Access request forms (Seedling + Sweet Pea)
│   ├── redeem.html        # Invite-code redemption
│   ├── suggest.html       # Service suggestion form
│   ├── support.html       # Anonymous crypto donation page
│   ├── about.html         # Mission, self-hosting rationale, costs, FOSS
│   ├── status.html        # Live status + incidents (Uptime Kuma + n8n)
│   ├── changelog.html     # GitHub commits feed (homelab + website)
│   ├── contact.html       # Contact + "before you write" checklist
│   ├── success.html       # Confirmation (?type=donation|redeem|...)
│   ├── error.html, 404.html
│   ├── manifest.json      # PWA manifest (installable, shortcuts, maskable icon)
│   ├── sw.js              # Service worker (stale-while-revalidate)
│   ├── _partials/         # Shared nav + footer includes (fetched at runtime)
│   ├── src/index.js       # Worker: geo/ASN gate, 404, /api/commits and
│   │                      #   /api/suggest proxies
│   ├── assets/            # css/ js/ icons/ — shared theme + page packs
│   ├── DEPLOY.md          # Deploy notes
│   ├── fetch-icons.sh     # Icon refresh helper
│   └── wrangler.jsonc     # Worker config (routes, assets)
├── dashboard/             # Members' dashboard Worker (OIDC PKCE, KV sessions)
└── email-auto-reply/      # Cloudflare Email Worker: auto-acks support mail
    ├── src/index.js       #   uses send_email binding — no server involved
    └── wrangler.toml
docs/screenshots/          # README screenshots
```

---

## Stack

| Layer | Tech |
|-------|------|
| Hosting | Cloudflare Workers + Workers Assets |
| Frontend | Vanilla HTML / CSS / JS (no framework, no build step) |
| Fonts | Self-hosted Instrument Serif, Archivo, Inter, JetBrains Mono (woff2, `font-display: swap`) |
| PWA | `manifest.json` + service worker (`sw.js`) |
| Backend | n8n webhooks at `https://subscribe.mysweetpea.cc/webhook/*`, Cloudflare Turnstile |
| Status | Uptime Kuma public page at `https://status.mysweetpea.cc` |
| Email | Cloudflare Email Worker (auto-reply) |

---

## Screenshots

| | |
|---|---|
| ![MySweetPea homepage — hero with live status](docs/screenshots/website-home.png) | ![Services page — live service catalog](docs/screenshots/website-services.png) |

---

## How it works

### Static pages, dynamic features

The site is static, but several pages POST to webhooks at
`https://subscribe.mysweetpea.cc/webhook`:

| Page | Endpoint | Purpose |
|------|----------|---------|
| form.html | `/webhook/donation-request` | Seedling ($5) access request |
| form.html | `/webhook/sweetpea-request` | Sweet Pea access request |
| redeem.html | `/webhook/check-code` | Live invite-code + username validation |
| redeem.html | `/webhook/redeem-code` | Account creation from invite |
| suggest.html | `/api/suggest` → `/webhook/suggest` | Service suggestion (Worker proxy) |
| status.html | `/webhook/incidents` (GET) | Active incidents feed |

Expected responses are JSON: `{ "ok": true }` on success, or
`{ "ok": false, "msg": "..." }` on failure (msg is shown on the button).

After a successful form submission the user is redirected to
`/success.html?type=seedling` or `/success.html?type=sweetpea-request`; the
success page reads the `type` param and shows the appropriate message and
next-steps list. Redemption (`redeem.html`) shows an in-page success screen and
then sends the member to the dashboard.

### Email auto-reply worker

`workers/email-auto-reply` acknowledges inbound mail to the support address
using Cloudflare's `send_email` binding — a reply goes out with zero servers.
See [`workers/email-auto-reply/README.md`](workers/email-auto-reply/README.md).

---

## Security

The site's **Content-Security-Policy and security headers are a static
`_headers` file**, applied by Cloudflare's assets layer. Inline scripts are
allowed by build-time sha256 hashes — `rebuild_csp.py` computes the hash list,
and the deploy gate (`deploy.py`) fails when it drifts.

- `script-src 'self' https://challenges.cloudflare.com 'sha256-…'` — hashed
  inline scripts plus the Turnstile widget script (no `unsafe-inline`)
- `style-src 'self' 'unsafe-inline'` — styles use `unsafe-inline` without a
  nonce (per CSP spec `unsafe-inline` is ignored when a nonce is present)
- `object-src 'none'`, `base-uri 'self'`, `form-action 'self' https://subscribe.mysweetpea.cc`
- `frame-ancestors 'none'`, `frame-src https://challenges.cloudflare.com`,
  `upgrade-insecure-requests`

Headers on every response (from `_headers`):

- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Referrer-Policy: strict-origin-when-cross-origin`
- `Permissions-Policy` (camera/mic/geolocation/payment/usb disabled)
- `Strict-Transport-Security` (2-year, preload)
- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Embedder-Policy: credentialless`
- `X-DNS-Prefetch-Control: off`

Canonical links and the JSON-LD `Organization` schema are baked into the HTML at
build time (`bake_html.py`), not injected per request.

The Worker (`workers/site/src/index.js`) runs before every static asset
(`assets.run_worker_first: true`) and:

- **Gates by geography and network** — only US-NJ, US-MD, US-NY and CA-ON are
  served; hosting/VPS ASNs are refused with a dark 403 page. `/.well-known/*`
  stays open for Matrix federation.
- Serves `404.html` for unknown HTML routes
- Proxies `/api/commits` to GitHub (token stays server-side, 5-min cache)
- Proxies `/api/suggest` to the n8n suggestion webhook for signed-in members

All anonymous form POSTs are also **Cloudflare Turnstile**-verified in n8n —
the token is validated server-side before any DB or mail work happens.

> **Note:** the Worker must be redeployed (`wrangler deploy`) after any change
> to `src/index.js`; static asset changes (HTML/CSS/JS) go live with the same
> deploy. Run `python deploy.py` first — it re-hashes every asset pin,
> regenerates `sw.js`, and runs the gates (refs, CSP hashes, interactions).

---

## Deployment

```bash
cd workers/site
python3 deploy.py        # gates: re-hash pins, regenerate sw.js, CSP check
git add -A && git commit && git push
npx wrangler deploy
```

Details in [`workers/site/DEPLOY.md`](workers/site/DEPLOY.md). The Worker
runs before static assets (`run_worker_first`), applies the geo/ASN gate, and
intercepts unknown HTML routes with `404.html`. The dashboard Worker
(`workers/dashboard`) deploys separately from its own directory.

---

## Design system

Shared tokens live in `workers/site/assets/css/site.css`:

- `--primary` (#8FAFB5) nordic teal, `--sage` (#A3C9B6) stem sage accents
- Dark background (#0C1316) with glassmorphic cards (blur + transparency)
- `glass-text` shimmer headings, floating petals canvas, glow-on-hover cards
- Dark/light theme toggle (persisted in `localStorage`)
- Animations respect `prefers-reduced-motion`

Page-specific styles live in the shared `site.css` scoped via
`body[data-page]`.

---

## Accessibility

- Skip-to-content link and semantic landmarks on every page
- Keyboard-accessible service cards, crypto selectors, tabs, and modals
- Focus-visible outlines; decorative elements are `aria-hidden`
- `noindex` on success and 404 pages
- Command palette (Ctrl+K) for keyboard-first navigation

---

## Wallet addresses

Crypto wallet addresses live in the `WALLETS` object at the top of
`workers/site/assets/js/form-page.js` (still `'Coming Soon'` placeholders) —
the `support.html` crypto buttons stay disabled ("Soon") until real addresses
exist. Update the object and re-enable the buttons together.

---

## License / contact

Questions: support@mysweetpea.cc
Infrastructure: https://github.com/mysweetpea/mysweetpea-homelab
This site: https://github.com/mysweetpea/mysweetpea-website
