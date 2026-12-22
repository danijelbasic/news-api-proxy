#!/usr/bin/env bash
# Smoke-tests a deployed news-api-worker. Used by the deploy and rollback workflows and the cf-deploy/cf-rollback skills.
#
# Usage: scripts/smoke-test.sh [worker-url]
#
# Checks:
#   1. OPTIONS from an allowed origin returns 204 and echoes the origin (no NewsAPI call).
#   2. GET ?category=technology returns 200 JSON with articles. This reads KV, so it normally costs no NewsAPI call;
#      only a category that was never stored is fetched once (X-News-Cache: MISS).
# STALE (data older than 6 hours) is reported as a warning, not a failure. An empty 200 passes only if the kill
# switch is off in wrangler.jsonc.
set -euo pipefail

url="${1:-https://news-api-worker.newsapi-org-proxy.workers.dev}"
origin='https://main--site--org.aem.live'
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fail() {
	echo "::error::$1"
	exit 1
}

# A new version can take a few seconds to reach every Cloudflare location; retry transient errors.
curl_opts=(--silent --show-error --retry 3 --retry-delay 5 --retry-all-errors --max-time 20)

echo "Smoke-testing $url"

# 1. CORS preflight
curl "${curl_opts[@]}" -X OPTIONS -H "Origin: $origin" -D "$tmp/options.txt" -o /dev/null "$url"
status="$(head -n1 "$tmp/options.txt" | awk '{print $2}')"
allow="$(grep -i '^access-control-allow-origin:' "$tmp/options.txt" | cut -d' ' -f2- | tr -d '\r' || true)"
[ "$status" = "204" ] || fail "OPTIONS returned $status, expected 204"
[ "$allow" = "$origin" ] || fail "OPTIONS Access-Control-Allow-Origin was '$allow', expected '$origin'"
echo "OK  OPTIONS: 204, origin echoed"

# 2. One headlines request
curl "${curl_opts[@]}" -D "$tmp/get.txt" -o "$tmp/body.json" "$url?category=technology"
status="$(head -n1 "$tmp/get.txt" | awk '{print $2}')"
cache="$(grep -i '^x-news-cache:' "$tmp/get.txt" | cut -d' ' -f2- | tr -d '\r' || true)"
[ "$status" = "200" ] || fail "GET returned $status, expected 200"

if [ ! -s "$tmp/body.json" ]; then
	script_dir="$(cd "$(dirname "$0")" && pwd)"
	if grep -q '"NEWS_ENABLED": "true"' "$script_dir/../wrangler.jsonc"; then
		fail "GET returned an empty body, but the kill switch is on in wrangler.jsonc"
	fi
	echo "OK  GET: empty 200, the kill switch is off in wrangler.jsonc"
	exit 0
fi

summary="$(node -e '
	const body = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
	if (!Array.isArray(body.articles) || body.articles.length === 0) { console.error("no articles in the response"); process.exit(1); }
	console.log(`${body.articles.length} articles, totalResults ${body.totalResults}, stale ${body.stale}`);
' "$tmp/body.json")" || fail "GET body was not the expected JSON"

case "$cache" in
HIT | MISS) echo "OK  GET: 200, X-News-Cache $cache, $summary" ;;
STALE) echo "::warning::GET: X-News-Cache STALE ($summary). Scheduled refreshes have been failing; check the Worker's 'Refresh failed' logs." ;;
*) fail "GET X-News-Cache was '$cache', expected HIT, MISS or STALE" ;;
esac
