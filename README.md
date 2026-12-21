# NewsAPI Proxy (Cloudflare Worker)

A lightweight Cloudflare Worker proxy for [NewsAPI.org](https://newsapi.org), built to power an Adobe Edge Delivery Services (EDS) `news-feed` [block](https://github.com/danijelbasic/news-worldwide) without exposing API keys in the browser or hitting free-tier CORS and rate-limit restrictions.

## Features
- **Secret protection:** Keeps `NEWSAPI_KEY` server-side via Cloudflare Worker Secrets (`.dev.vars` locally).
- **In-memory caching:** Caches upstream NewsAPI responses by `category` for **30 minutes** to stay well within NewsAPI's 100-requests/day Developer quota.
- **Built-in pagination:** Slices cached results by `page` and `pageSize` without consuming extra upstream API requests.
- **Responsive WebP image optimization:** Wraps image URLs with [wsrv.nl](https://wsrv.nl) to generate `400w`, `600w`, and `800w` `16:9` WebP `srcset` variants.
- **CORS support:** Allows browser requests from `http://localhost`, `http://127.0.0.1` (any port), `https://*.aem.page`, and `https://*.aem.live`. Other origins get no CORS headers.
- **Stale fallback:** Serves cached articles if NewsAPI fails or hits a rate limit.
- **Kill switch:** Set `NEWS_ENABLED` in `wrangler.jsonc` to anything other than `"true"` (and redeploy) to make the Worker return an empty `200` without calling NewsAPI.

---

## Local Development

1. **Install dependencies:**
   ```bash
   npm install
   ```

   Then enable the repo's git hooks, which block commits and pushes to `main` (work on a feature branch and open a PR instead):
   ```bash
   git config core.hooksPath .githooks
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
   curl -i "http://127.0.0.1:8787?category=technology"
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
   curl -i "https://news-api-worker.newsapi-org-proxy.workers.dev?category=technology"
   ```

---

## API Reference

### `GET /`

#### Query Parameters

| Parameter | Default | Description |
| :--- | :--- | :--- |
| `category` | `technology` | One of `business`, `entertainment`, `general`, `health`, `science`, `sports`, `technology` |
| `page` | `1` | 1-indexed page number |
| `pageSize` | `8` | Articles per page (`1`–`24`) |

**US news only.** Headlines are always fetched for the US, and a `country` parameter is ignored. This is a constraint of the news provider: NewsAPI's [top-headlines endpoint](https://newsapi.org/docs/endpoints/top-headlines) supports only `us` as a country.

#### Example Request
```bash
curl -i "http://127.0.0.1:8787?category=technology"
```

#### Example Response
```json
{
  "articles": [
    {
        "title": "Update to the Warhammer 40,000 rules site - Warhammer Community",
        "description": "The Munitorum Field Manual is changing",
        "url": "https://www.warhammer-community.com/articles/hinyh1uu/update-to-the-warhammer-40000-rules-site",
        "image": "https://wsrv.nl/?url=https%3A%2F%2Fassets.warhammer-community.com%2F40k_update-dec09-1-feature-t8lqvxob1f.jpg&w=800&h=450&fit=cover&output=webp&q=80",
        "srcset": "https://wsrv.nl/?url=https%3A%2F%2Fassets.warhammer-community.com%2F40k_update-dec09-1-feature-t8lqvxob1f.jpg&w=400&h=225&fit=cover&output=webp&q=80 400w, https://wsrv.nl/?url=https%3A%2F%2Fassets.warhammer-community.com%2F40k_update-dec09-1-feature-t8lqvxob1f.jpg&w=600&h=338&fit=cover&output=webp&q=80 600w, https://wsrv.nl/?url=https%3A%2F%2Fassets.warhammer-community.com%2F40k_update-dec09-1-feature-t8lqvxob1f.jpg&w=800&h=450&fit=cover&output=webp&q=80 800w",
        "source": "Warhammer-community.com",
        "publishedAt": "2026-12-09T10:32:16Z"
    },
	// ...
    {
        "title": "Zelda: Tears Of The Kingdom Update Now Live (Version 1.5.0), Here Are The Patch Notes - Nintendo Life",
        "description": "A small but welcome patch",
        "url": "https://www.nintendolife.com/news/2026/12/zelda-tears-of-the-kingdom-update-now-live-version-1-5-0-here-are-the-patch-notes",
        "image": "https://wsrv.nl/?url=https%3A%2F%2Fimages.nintendolife.com%2F02a5248bb3cf6%2F1280x720.jpg&w=800&h=450&fit=cover&output=webp&q=80",
        "srcset": "https://wsrv.nl/?url=https%3A%2F%2Fimages.nintendolife.com%2F02a5248bb3cf6%2F1280x720.jpg&w=400&h=225&fit=cover&output=webp&q=80 400w,https://wsrv.nl/?url=https%3A%2F%2Fimages.nintendolife.com%2F02a5248bb3cf6%2F1280x720.jpg&w=600&h=338&fit=cover&output=webp&q=80 600w,  https://wsrv.nl/?url=https%3A%2F%2Fimages.nintendolife.com%2F02a5248bb3cf6%2F1280x720.jpg&w=800&h=450&fit=cover&output=webp&q=80 800w",
        "source": "Nintendo Life",
        "publishedAt": "2026-12-09T00:55:00Z"
    }
  ],
  "totalResults": 60,
  "page": 1,
  "pageSize": 8,
  "totalPages": 8,
  "stale": false
}
```
