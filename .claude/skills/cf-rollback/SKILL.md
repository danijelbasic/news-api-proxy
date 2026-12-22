---
name: cf-rollback
description: Roll the production news-api-worker back to an earlier Cloudflare version, after choosing the target and an explicit confirmation, then smoke-test it and explain how to make the fix permanent.
disable-model-invocation: true
---

# Roll back the production Worker

This changes **production**. Work from the repo root. A rollback switches traffic to an earlier, already uploaded version; it doesn't change `main`, KV data, secrets or the Cron Trigger.

Flags below were checked against Wrangler 4.176 (`wrangler rollback [version-id] -m <reason> -y`). If `npx wrangler --version` reports a different major version, check the current docs (https://developers.cloudflare.com/workers/wrangler/commands/) first, as AGENTS.md requires.

## 1. Find the target version

1. `npx wrangler whoami --json` must succeed. If it fails and the user doesn't want to log in, use the GitHub workflow instead (step 3, option B).
2. Show the last deployments, newest last: `npx wrangler deployments list --json`. For each of the last 5, show `created_on`, `versions[0].version_id`, its `percentage` and `annotations["workers/message"]` (the deploy message starts with the git commit, e.g. `ac31756 Fetch 100 articles…`; rollbacks start with `Rollback`).
3. The current version is the **last** entry. Unless the user names one, the target is the entry before it.
4. Warn before rolling back to a version deployed **before `179a7f6` (PR #13, 2026-12-21 23:04 UTC)**, for example `e96629ee-…` or older. Those versions have no `scheduled` handler and use the old in-memory cache: the Cron Trigger keeps firing but its runs fail, KV stops being refreshed, and visitor requests call NewsAPI again (quota exposure, the country allowlist returns). Only do it if the user confirms after this warning.

## 2. Confirm

Show the current version, the target version (id, date, message), and the reason the user gives. Then ask for an explicit yes. Anything else means stop.

## 3. Roll back

Option A, locally (default when logged in):
```bash
npx wrangler rollback <target-version-id> --message "Rollback: <reason>" --yes
```

Option B, through GitHub (no local login needed, also usable from the Actions tab):
```bash
gh workflow run rollback.yml -f version_id=<target-version-id> -f reason="<reason>"
```
Then watch it: `gh run watch "$(gh run list --workflow rollback.yml --limit 1 --json databaseId -q '.[0].databaseId')" --exit-status`. The workflow runs the same smoke test as step 4.

## 4. Verify

1. `npx wrangler deployments status`: the target version must have 100% of traffic.
2. `scripts/smoke-test.sh`: OPTIONS, then one `?category=technology` request. It reads KV, so it normally costs no NewsAPI call. Report its output lines.

If the smoke test fails, say so plainly and offer to roll back to another version (back to step 1). Never roll back again without a new explicit yes.

## 5. Make it permanent

Tell the user:
- `main` still contains the bad change. The Deploy workflow redeploys `main` on the next merge that touches `src/`, `wrangler.jsonc` or the dependencies, which would undo this rollback.
- Fix forward or revert the bad commit in a PR (`git revert <sha>` on a branch), and merge it; the Deploy workflow then deploys the fixed `main`.
- Until then, avoid merging PRs that would trigger the Deploy workflow, or check the Actions tab after each merge.
