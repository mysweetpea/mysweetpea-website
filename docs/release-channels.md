# Release channels

`main` is the only branch and the production lane for both Workers.

- **Marketing site (`mysweetpea.cc`)** — Cloudflare Workers Builds deploys the
  `site` Worker from `main`.
- **Dashboard (`dashboard.mysweetpea.cc`)** — `cd workers/dashboard && npx
  wrangler deploy` from `main`.

The `stable` branch was retired on 2026-12-08 and `experimental` was retired on
2026-12-17. There is no separate integration branch or promotion PR: work is
verified locally (npm tests + Playwright/WebKit where relevant), committed to
`main`, and deployed/verified live.

`preview_urls = true` stays enabled in both Worker configs so a production
deploy does not disable Version URLs. Need a throwaway preview? Upload a
version from `main` with `wrangler versions upload` (optionally with a preview
alias) and test that URL — never point production traffic at it.
