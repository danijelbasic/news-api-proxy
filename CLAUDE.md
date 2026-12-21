# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## What this is

A single-file Cloudflare Worker (`src/index.js`, plain JS, no build step) that proxies NewsAPI.org's `top-headlines` endpoint for an Adobe Edge Delivery Services `news-feed` block. API reference and example responses are in `README.md`.

## Commands

- `npm run dev` / `npx wrangler dev`: local server on `http://127.0.0.1:8787`
- `npm test`: one Vitest run inside the Workers runtime (`@cloudflare/vitest-plugin`, config from `wrangler.jsonc`); `npm run test:watch` for watch mode
- `npm run format` / `npm run format:check`: Prettier on `src` and `test`
- Single test: `npx vitest run -t "<test name>"` or `npx vitest run test/index.spec.js`
- `npx wrangler deploy`: deploy; secrets via `npx wrangler secret put NEWSAPI_KEY` or `npx wrangler secret bulk .dev.vars`

There is no lint script. Formatting follows `.prettierrc`: tabs, single quotes, semicolons, printWidth 140. `package.json` and `package-lock.json` are the exception: they use npm's 2-space indentation (set in `.editorconfig`), so npm and Dependabot don't produce whitespace diffs.

`test/index.spec.js` covers the kill switch, CORS, input normalization, pagination, transformation, caching (TTL via fake `Date`) and upstream failures. It stubs upstream calls with `vi.spyOn(globalThis, 'fetch')`, so tests never call NewsAPI, and re-imports the Worker in `beforeEach` so each test starts with an empty module-level cache. It also spies on `console.error`, which silences the Worker's error logs and lets tests assert on them. The `test` job in `.github/workflows/test.yml` runs `npm run format:check` and `npm test` on every PR and is a required check in the "Protect main" ruleset, so a PR with failing tests or unformatted code can't be merged. Dependabot (`.github/dependabot.yml`) opens weekly grouped update PRs for GitHub Actions and npm.

## Configuration

- `NEWSAPI_URL`: a plain var in `wrangler.jsonc`, the upstream endpoint
- `NEWSAPI_KEY`: a secret, set in `.dev.vars` locally
- `NEWS_ENABLED`: **kill switch**. Unless it is exactly the string `"true"` (and `NEWSAPI_KEY` is set), every request returns an empty 200 with CORS headers. It is a plain var in `wrangler.jsonc`. Don't also set it in `.dev.vars` (which would override it locally) or as a secret (a secret with the same name as a var makes `wrangler deploy` fail).

## Request flow (src/index.js)

1. CORS: the request's origin is echoed back if it is `http://localhost` or `http://127.0.0.1` (any port), or `https://*.aem.page` / `https://*.aem.live`. Any other origin, or no `Origin` header, gets no CORS headers (only `Vary: Origin`), so browsers on other sites can't read the response. Non-browser callers are still served. Only `GET` and `OPTIONS` are accepted.
2. Input normalization: `category` is checked against an allowlist (default `technology`), `country` is not read: news is always fetched for the US (the `COUNTRY` constant), because NewsAPI's top-headlines endpoint supports only `us`, a constraint of the external news provider. `pageSize` is floored and clamped to 1–24 (default 8), and `page` is floored and at least 1. There is no `q` keyword filter: it was removed because every distinct value cost a NewsAPI call.
3. Caching: a module-level `Map` in each isolate, keyed by `us:<category>`, with a 30-minute TTL. On a cache miss the Worker fetches upstream with `pageSize=60` and a 5-second timeout, so pagination is just slicing the cached list and costs no extra NewsAPI calls. The NewsAPI Developer tier allows 100 requests/day, which is why this design exists. If the upstream call fails, any expired entry is served instead (`stale: true`, `X-News-Cache: STALE-FALLBACK`). If nothing is cached, the Worker returns 502 with a generic `{ "error": "Unable to fetch news" }`. The reason (NewsAPI message, HTTP status or timeout) is only logged with `console.error`, never sent to the client.
4. Transformation, applied before caching: articles with no title or titled `[Removed]` are dropped, and `urlToImage` (only if it parses as an `http:` or `https:` URL, else `image` and `srcset` are empty) is rewritten into `wsrv.nl` 16:9 WebP URLs (`image` = 800w, plus a `srcset` with 400w, 600w and 800w).
5. All responses (including kill-switch, 405 and 502) go through the `respond()` helper and send `Cache-Control: no-store` so the edge and browsers never cache them, plus `X-News-Cache: HIT|MISS|STALE-FALLBACK` for debugging.
