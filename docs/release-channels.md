# Website release channels

## Branches and Cloudflare

- `experimental` — the integration/preview lane. Push changes here first.
- `stable` — the production lane. Cloudflare Workers Builds must use this as
  the **production branch** for the `site` Worker.
- `main` — historical default; it is not a deployment lane.

Production deploy (`mysweetpea.cc` and `www.mysweetpea.cc`) is allowed only
from `stable`. Experimental deployments must use a preview/version URL and
must not be promoted to the production route until the gates below pass.

The experimental alias is `https://experimental-site.mysweetpea.workers.dev`.
It is created with `wrangler versions upload --preview-alias experimental`;
the Worker's `workers.dev` production route is disabled, while Version URLs
are enabled. The alias does not change `mysweetpea.cc` traffic.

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
5. Merge `experimental` into `stable` through a promotion PR with the check
   results and soak window. Confirm the Worker deployment then re-verify the
   live URLs (including cache-busted responses).

## Production Worker config

`workers/site/wrangler.jsonc` is the only live marketing-site config. The
`workers/site-astro/` tree is a reverted experiment and must not be deployed
to the production routes.

If the Cloudflare Git integration still lists `main` as production, change it
to `stable` **before** pushing production code to `stable`; otherwise the
first push to `stable` will not deploy and `main` remains an unsafe bypass.