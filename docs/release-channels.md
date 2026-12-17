# Website release channels

## Branches and Cloudflare

- `experimental` — the integration/preview lane. Push changes here first.
- `main` — the production lane and Cloudflare Workers Builds production branch
  for the `site` Worker.

The previous `stable` branch was retired on 2026-12-08. There is no separate
production branch: a verified change promoted to `main` deploys live.

Production deploys (`mysweetpea.cc` and `www.mysweetpea.cc`) are allowed only
from `main`. Experimental deployments must use a preview/version URL and must
not be promoted to the production routes until the gates below pass.

The experimental alias is `https://experimental-site.mysweetpea.workers.dev`.
It is created with `wrangler versions upload --preview-alias experimental`;
the Worker's `workers.dev` production route is disabled, while Version URLs
are enabled. The alias does not change `mysweetpea.cc` traffic.

The dashboard Worker uses the same preview lane:
`https://experimental-dashboard.mysweetpea.workers.dev`, created from
`workers/dashboard/` with
`wrangler versions upload --preview-alias experimental --var APP_URL:https://experimental-dashboard.mysweetpea.workers.dev`.
The dashboard OIDC provider allows that callback. Never `wrangler deploy` the
dashboard from `experimental`.

## Gates

1. From `workers/site/`, run `python deploy.py --check`, `python deploy.py`,
   the JS/JSON/CSP checks, and the relevant Playwright/WebKit checks.
2. Verify at iPhone width and the ~1097px Firefox-family desktop viewport.
3. Verify the experimental preview URL with a clean browser profile. For
   inline-script changes, run `python rebuild_csp.py` and verify the deployed
   CSP rather than relying on localhost (localhost does not enforce the
   production CSP).
4. Soak the exact experimental revision for **72 hours**. Keep a forward-fix
   ready for any regression; do not roll back schema/data migrations blindly.
5. Merge `experimental` into `main` through a promotion PR with the check
   results and soak window. Confirm the Worker deployment, then re-verify the
   live URLs (including cache-busted responses).

## Production Worker config

`workers/site/wrangler.jsonc` is the only live marketing-site config. The
`workers/site-astro/` tree is a reverted experiment and must not be deployed
to the production routes.

Keep `preview_urls: true` in the production config so a production
`wrangler deploy` does not disable Version URLs for the experimental lane.
The Worker's public `workers.dev` production route stays disabled; experimental
access uses its preview alias/version URL.

Cloudflare Builds must target `main` for production. Its non-production
trigger excludes `main`; with `stable` removed, `experimental` is the only
remaining preview branch.
