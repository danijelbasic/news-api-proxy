# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## What this is

A single-file Cloudflare Worker (`src/index.js`, plain JS, no build step) that proxies NewsAPI.org's `top-headlines` endpoint for an Adobe Edge Delivery Services `news-feed` block. API reference and example responses are in `README.md`.

## Git workflow

Never commit or push to `main`, and never use `--no-verify`. Create a branch and open a PR. The git hooks in `.githooks` (enabled by `npm install` through the `prepare` script) block commits and pushes to `main` locally, and the "Protect main" ruleset rejects them on GitHub. For Claude Code, a PreToolUse hook (`.claude/hooks/protect-main.sh`, registered in `.claude/settings.json`) also blocks Bash commands that commit or push to `main` or use `--no-verify` (or `git commit -n`).

## Commands

- `npm run dev` / `npx wrangler dev`: local server on `http://127.0.0.1:8787`
- `npm test`: one Vitest run inside the Workers runtime (`@cloudflare/vitest-plugin`, config from `wrangler.jsonc`); `npm run test:watch` for watch mode
- `npm run format` / `npm run format:check`: Prettier on `src` and `test`
- Single test: `npx vitest run -t "<test name>"` or `npx vitest run test/index.spec.js`
- `npx wrangler deploy`: manual deploy (normally the Deploy workflow deploys `main`); `scripts/smoke-test.sh [url]` checks a deployed Worker; secrets via `npx wrangler secret put NEWSAPI_KEY` or `npx wrangler secret bulk .dev.vars`

There is no lint script. Formatting follows `.prettierrc`: tabs, single quotes, semicolons, printWidth 140. `package.json` and `package-lock.json` are the exception: they use npm's 2-space indentation (set in `.editorconfig`), so npm and Dependabot don't produce whitespace diffs.

`test/index.spec.js` covers the kill switch, CORS, input normalization, pagination, transformation, caching in KV, the scheduled refresh (`worker.scheduled()` with `createScheduledController`) and upstream failures. It stubs upstream calls with `vi.spyOn(globalThis, 'fetch')`, so tests never call NewsAPI, and deletes the 7 KV keys in `beforeEach` so each test starts with an empty cache (the Vitest plugin provides a local `NEWS_CACHE`). It also spies on `console.error`, which silences the Worker's error logs and lets tests assert on them. The `test` job in `.github/workflows/test.yml` runs `npm run format:check` and `npm test` on every PR and is a required check in the "Protect main" ruleset, so a PR with failing tests or unformatted code can't be merged. Dependabot (`.github/dependabot.yml`) opens weekly grouped update PRs for GitHub Actions and npm.

**Deployment is automatic:** `.github/workflows/deploy.yml` deploys `main` to production (no approval step) after every merge that changes `src/`, `wrangler.jsonc`, `package.json`, `package-lock.json` or `scripts/smoke-test.sh`, then runs `scripts/smoke-test.sh`. So merging such a PR is a production deploy. `.github/workflows/rollback.yml` is a manual rollback (`gh workflow run rollback.yml -f reason=... [-f version_id=...]`); both share the `production` concurrency group and need the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets. The `cf-deploy` skill is for manual deploys, `cf-rollback` for guided rollbacks. A rollback doesn't change `main`: the next deploy brings the bad change back unless it's reverted in a PR.

## Configuration

- `NEWSAPI_URL`: a plain var in `wrangler.jsonc`, the upstream endpoint
- `NEWSAPI_KEY`: a secret, set in `.dev.vars` locally
- `NEWS_CACHE`: KV namespace binding in `wrangler.jsonc` (namespace id `d3de37f6136f45928feaeb9eaa17dbaa`), holding one JSON entry `{ articles, fetchedAt }` per `us:<category>` key, with no expiry
- `triggers.crons`: `0 */2 * * *` runs the `scheduled` handler, which refreshes all 7 categories (84 NewsAPI calls a day)
- `NEWS_ENABLED`: **kill switch**. Unless it is exactly the string `"true"` (and `NEWSAPI_KEY` is set), every request returns an empty 200 with CORS headers, and the scheduled refresh is skipped. It is a plain var in `wrangler.jsonc`. Don't also set it in `.dev.vars` (which would override it locally) or as a secret (a secret with the same name as a var makes `wrangler deploy` fail).

## Request flow (src/index.js)

Diagrams of this flow, the components and the scheduled refresh are in `docs/architecture.md` (Mermaid). Update them when the flow changes.

1. CORS: the request's origin is echoed back if it is `http://localhost` or `http://127.0.0.1` (any port), or `https://*.aem.page` / `https://*.aem.live`. Any other origin, or no `Origin` header, gets no CORS headers (only `Vary: Origin`), so browsers on other sites can't read the response. Non-browser callers are still served. Only `GET` and `OPTIONS` are accepted.
2. Input normalization: `category` is checked against an allowlist (default `technology`), `country` is not read: news is always fetched for the US (the `COUNTRY` constant), because NewsAPI's top-headlines endpoint supports only `us`, a constraint of the external news provider. `pageSize` is floored and clamped to 1–24 (default 8), and `page` is floored and at least 1. There is no `q` keyword filter: it was removed because every distinct value cost a NewsAPI call.
3. Caching: requests read `us:<category>` from the `NEWS_CACHE` KV namespace and never refresh it; the Cron Trigger's `scheduled` handler fetches every category in turn (upstream `pageSize=100`, NewsAPI's maximum, which costs the same one call; 5-second timeout) and overwrites the keys. A failed refresh logs `console.error` and keeps the previous value. Pagination slices the stored list, so it costs no NewsAPI calls. The NewsAPI Developer tier allows 100 requests/day, which is why this design exists (README, "Caching and the NewsAPI quota"). Entries older than 6 hours are served with `stale: true`. Only if a key does not exist yet does the request fetch it once and write it (`MISS`); a failed KV write there is logged and the data still served (KV allows 1 write per second per key). If that fetch fails, the Worker returns 502 with a generic `{ "error": "Unable to fetch news" }`; the reason is only logged with `console.error`, never sent to the client.
4. Transformation, applied before caching: articles with no title or titled `[Removed]` are dropped, and `urlToImage` (only if it parses as an `http:` or `https:` URL, else `image` and `srcset` are empty) is rewritten into `wsrv.nl` 16:9 WebP URLs (`image` = 800w, plus a `srcset` with 400w, 600w and 800w).
5. All responses (including kill-switch, 405 and 502) go through the `respond()` helper and send `Cache-Control: no-store` so the edge and browsers never cache them, plus `X-News-Cache: HIT|STALE|MISS` for debugging.
