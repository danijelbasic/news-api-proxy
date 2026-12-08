# NewsAPI Proxy (Cloudflare Worker)

A lightweight Cloudflare Worker proxy for [NewsAPI.org](https://newsapi.org), built to power an Adobe Edge Delivery Services (EDS) `news-feed` [block](https://github.com/danijelbasic/news-worldwide) without exposing API keys in the browser or hitting free-tier CORS and rate-limit restrictions.

## Features
- **Secret protection:** Keeps `NEWSAPI_KEY` server-side via Cloudflare Worker Secrets (`.dev.vars` locally).
- **In-memory caching:** Caches upstream NewsAPI responses by `(country, category, q)` for **30 minutes** to stay well within NewsAPI's 100-requests/day Developer quota.
- **Built-in pagination:** Slices cached results by `page` and `pageSize` without consuming extra upstream API requests.
- **CORS support:** Allows requests from `localhost`, `127.0.0.1`, `*.aem.page`, and `*.aem.live`.
- **Stale fallback:** Serves cached articles if NewsAPI fails or hits a rate limit.

---

## Local Development

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Create a `.dev.vars` file in the project root:**
   ```env
   NEWSAPI_KEY=your_newsapi_org_api_key
   ```

3. **Start the local Worker server:**
   ```bash
   npx wrangler dev
   ```
   The API will be available at `http://127.0.0.1:8787`.

4. **Test the Worker:**
    ```bash
   curl -i curl -i "http://127.0.0.1:8787?category=technology&country=us"
   ```
---

## Deployment

1. **Upload your API key secret to Cloudflare:**
   ```bash
   npx wrangler secret put NEWSAPI_KEY
   ```
   or
   ```bash
   npx wrangler secret bulk .dev.vars
   ```

2. **Deploy the Worker:**
   ```bash
   npx wrangler deploy
   ```
3. **Test the Worker:**
    ```bash
   curl -i "https://news-api-worker.newsapi-org-proxy.workers.dev?category=technology&country=us"
   ```

---

## API Reference

### `GET /`

#### Query Parameters

| Parameter | Default | Description |
| :--- | :--- | :--- |
| `category` | `technology` | One of `business`, `entertainment`, `general`, `health`, `science`, `sports`, `technology` |
| `country` | `us` | 2-letter ISO country code (e.g., `us`, `gb`, `ca`, `au`, `de`, `fr`, `in`, `it`, `jp`, `br`) |
| `q` | `""` | Optional keyword filter (max 50 characters) |
| `page` | `1` | 1-indexed page number |
| `pageSize` | `8` | Articles per page (`1`–`24`) |

