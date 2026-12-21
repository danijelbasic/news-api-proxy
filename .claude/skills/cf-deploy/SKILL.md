---
name: cf-deploy
description: Deploy the news-api-worker to Cloudflare production from an up-to-date main, after preflight checks and an explicit confirmation, then smoke-test the live Worker.
disable-model-invocation: true
---

# Deploy the Worker to Cloudflare

This deploys to **production**. Work from the repo root. Stop at the first failed check, say which one failed and why, and don't deploy.

Flags below were checked against Wrangler 4.171. If `npx wrangler --version` reports a different major version, check the current docs (https://developers.cloudflare.com/workers/wrangler/commands/) before relying on them, as AGENTS.md requires.

## 1. Preflight

1. **Code is merged and current.** Run `git fetch -q origin`, then check:
   - `git branch --show-current` is `main`
   - `git status --porcelain` is empty
   - `git rev-parse HEAD` equals `git rev-parse origin/main`

   If `main` is only behind, suggest `git pull --ff-only`. Otherwise tell the user what differs. Only merged, reviewed code gets deployed.
2. **Logged in.** `npx wrangler whoami --json` must succeed. If it fails, ask the user to run `! npx wrangler login` and stop.
3. **Secrets.** `npx wrangler secret list --format json` lists secret names only, never their values.
   - `NEWSAPI_KEY` must be present. If it's missing, tell the user to run `! npx wrangler secret put NEWSAPI_KEY`.
   - `NEWS_ENABLED` must **not** be present. A secret with the same name as a var makes `wrangler deploy` fail (CLAUDE.md). Tell the user to delete it with `npx wrangler secret delete NEWS_ENABLED`.
4. **Kill switch.** Read `NEWS_ENABLED` under `vars` in `wrangler.jsonc` and report its value. Anything other than `"true"` means the deployed Worker returns empty 200s. That isn't a failure, but say it plainly in the summary.
5. **KV namespace.** `npx wrangler kv namespace list` must include the `id` given for the `NEWS_CACHE` binding in `wrangler.jsonc`. If it doesn't, stop: the deploy would fail or bind the wrong namespace.
6. **Build check.** `npx wrangler deploy --dry-run` must succeed. This compiles and checks the Worker without uploading it.
7. **Tests.** `npm run format:check` and `npm test` must pass. The tests stub NewsAPI, so they cost no quota.

## 2. Confirm

Show a short summary:
- the commit: `git log -1 --format='%h %s'`
- the Worker name (`name` in `wrangler.jsonc`)
- the kill switch value
- the live deployment: the latest entry of `npx wrangler deployments list --json`, which is the **last** item in the array (`created_on`, `versions[0].version_id`, `annotations["workers/message"]`)

Then ask for an explicit yes to deploy. Anything other than a clear yes means stop without deploying.

## 3. Deploy

```bash
npx wrangler deploy --message "$(git log -1 --format='%h %s' | cut -c1-100)"
```

The message ties the Cloudflare version to the git commit. Don't pass `--keep-vars`: the vars in `wrangler.jsonc`, including the kill switch, are the source of truth. From the output, note the deployed URL, the **Current Version ID**, and that the output lists the `0 */2 * * *` schedule. A changed Cron Trigger can take up to 15 minutes to take effect.

## 4. Smoke test production

Use the `workers.dev` URL from the deploy output. The README has it: `https://news-api-worker.newsapi-org-proxy.workers.dev`.

1. `curl -si -X OPTIONS -H 'Origin: https://main--site--org.aem.live' <url>`: expect `204` and `Access-Control-Allow-Origin` echoing that origin. This makes no NewsAPI call. Without an allowed `Origin` header the Worker sends no CORS headers, by design.
2. One `curl -si "<url>?category=technology"`: expect `200` JSON and `X-News-Cache: HIT` (read from KV), or `MISS` if the category had never been stored (this spends one NewsAPI call and stores it). Run it only once. `STALE` means the entry is older than 6 hours, so the scheduled refreshes are failing: check the Worker's `Refresh failed` log lines.

Show only status lines, `X-News-Cache`, and `articles.length` / `totalResults`.

How to read the results:
- An empty-body `200` means the kill switch is off. That's expected if step 1.4 said so, and a failure otherwise.
- A `502` means the upstream call failed. The response body is generic: the reason is in the Worker's `NewsAPI fetch failed` log line (Cloudflare dashboard, Workers, `news-api-worker`, Observability). Don't retry the request to find out: each retry spends another NewsAPI call.

## 5. Report, and roll back if needed

Report the commit, the version id, the URL and the result of each check.

If a smoke test failed, offer to roll back to the previous version (the one shown in step 2). Ask for a yes first, then run:
```bash
npx wrangler rollback <previous-version-id> -m "Rollback: smoke test failed for <commit>" -y
```
Never roll back without the user's explicit yes.
