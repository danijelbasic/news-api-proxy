---
name: local-dev
description: Run the news-api-worker locally with wrangler dev on http://127.0.0.1:8787 and smoke-test it. Use when asked to run, start, serve or deploy the Worker locally.
---

# Run the Worker locally

Work from the repo root. The NewsAPI Developer quota is 100 requests/day, so make as few upstream calls as possible.

## 1. Preflight

1. If `node_modules` is missing, run `npm install`.
2. Check the secret **without printing it**:
   ```bash
   test -f .dev.vars && grep -q '^NEWSAPI_KEY=.\+' .dev.vars && echo ok || echo missing
   ```
   If the result is `missing`, stop. Tell the user to create `.dev.vars` with `NEWSAPI_KEY=<their key>` (README, "Local Development" step 2). Never `cat` or echo `.dev.vars`.
3. Check the kill switch override: `grep -q '^NEWS_ENABLED=' .dev.vars && echo set`. If it is set, warn that it overrides `NEWS_ENABLED` in `wrangler.jsonc` and should be removed (see CLAUDE.md).
4. Check the port: `lsof -nP -iTCP:8787 -sTCP:LISTEN`. If something is already listening, don't start a second server. Run the tests (step 2), then skip to step 4 and smoke-test the running one.

## 2. Run the tests

Run `npm test`. It takes about a second and uses no NewsAPI quota (upstream is stubbed). Note the pass/fail count and the names of any failing tests for the report.

Don't stop on failures: start the server anyway, because a common reason to run it is to debug a failing test. A failure here does mean the code isn't ready to deploy (the cf-deploy skill and the required `test` check on PRs both block on it).

## 3. Start the server

Run `npx wrangler dev` with the Bash tool's `run_in_background: true`, so it keeps running after this turn. Write down the task id it returns.

Wait for it to be ready with an until-loop, not a bare sleep, for example with a 60 s timeout:
```bash
until curl -s -o /dev/null http://127.0.0.1:8787 -X OPTIONS; do sleep 1; done
```
If it isn't ready by the timeout, read the background task's output and report the wrangler error.

## 4. Smoke test

1. `curl -si -X OPTIONS -H 'Origin: http://localhost:3000' http://127.0.0.1:8787`: expect `204` and `Access-Control-Allow-Origin: http://localhost:3000` (no upstream call). Without an allowed `Origin` header the Worker sends no CORS headers, by design.
2. `curl -si "http://127.0.0.1:8787?category=technology"`: expect `200` JSON and `X-News-Cache` of `MISS` (the local KV had no entry yet; this spends one NewsAPI call), `HIT`, or `STALE`. Local KV lives in `.wrangler/state` and persists between runs, and local dev never runs the Cron Trigger by itself, so after the first run this is usually `HIT` or `STALE` with old data.
3. Run the same request again: expect `X-News-Cache: HIT` or `STALE`, which shows the request read KV without calling NewsAPI.

Don't trigger the scheduled refresh unless the user asks: `curl "http://127.0.0.1:8787/cdn-cgi/local/scheduled?format=json"` runs it once and spends **7** NewsAPI calls (one per category). Expect `{"outcome":"ok",...}` and a `Scheduled refresh: 7/7 categories updated` line in the server output.

Show only the status line, the `X-News-Cache` header, and the article count/`totalResults`, not the full JSON.

How to read the results:
- A `200` with an **empty body** means the kill switch is active (`NEWS_ENABLED` is not `"true"`, or `NEWSAPI_KEY` is missing at runtime). Report it as that, not as a crash.
- `STALE` means the local entry is older than 6 hours. That's normal locally; offer the scheduled refresh above if the user wants fresh data.
- A `502` means the upstream call failed. The response body is generic: read the reason (e.g. invalid key, rate limit, timeout) from the `NewsAPI fetch failed` line in the background task's output.

## 5. Report

Tell the user:
- the URL: `http://127.0.0.1:8787`
- the test result (passed count, or the failing test names)
- pass/fail for each smoke-test check
- how to stop it: TaskStop with the background task id (only the server this skill started), or Ctrl-C if they run it themselves with `! npm run dev`
- for debugging, the Local Explorer: `http://127.0.0.1:8787/cdn-cgi/local/explorer/api` (see AGENTS.md)
