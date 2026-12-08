# Deploy locally

```
npx wrangler dev
curl -i "http://127.0.0.1:8787?category=technology&country=us"
```

# Deploy on Cloudflare

```
npx wrangler deploy
curl -i "https://news-api-worker.newsapi-org-proxy.workers.dev?category=technology&country=us"
```
If something is changed in environment variables:

```
npx wrangler secret bulk .dev.vars
```
