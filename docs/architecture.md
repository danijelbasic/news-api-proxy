# Architecture

Diagrams of the news-api-worker. They are written in [Mermaid](https://mermaid.js.org), which GitHub renders directly; edit the code blocks to update them.

- [Components](#components)
- [Request handling](#request-handling)
- [Scheduled refresh](#scheduled-refresh)

## Components

```mermaid
flowchart LR
    subgraph site["Adobe EDS site (*.aem.page, *.aem.live)"]
        block["news-feed block<br/>(visitor's browser)"]
    end

    subgraph cf["Cloudflare"]
        subgraph worker["news-api-worker (src/index.js)"]
            fetchH["fetch handler<br/>CORS, input normalization,<br/>pagination"]
            schedH["scheduled handler<br/>refreshes all 7 categories"]
        end
        cron(["Cron Trigger<br/>0 */2 * * * (every 2 h, UTC)"])
        kv[("Workers KV: NEWS_CACHE<br/>us:business … us:technology<br/>{ articles, fetchedAt }")]
        config["Config<br/>vars: NEWSAPI_URL, NEWS_ENABLED<br/>secret: NEWSAPI_KEY"]
    end

    newsapi["NewsAPI.org<br/>/v2/top-headlines<br/>(US only, 100 calls/day)"]
    wsrv["wsrv.nl<br/>image proxy (16:9 WebP)"]

    block -- "GET /?category=…&page=…" --> fetchH
    fetchH -- "read us:category" --> kv
    fetchH -. "only if the key was never stored" .-> newsapi
    cron -- "every 2 hours" --> schedH
    schedH -- "7 fetches" --> newsapi
    schedH -- "7 writes" --> kv
    config -.- worker
    block -- "loads images from srcset URLs" --> wsrv
```

- **The browser never talks to NewsAPI.** The API key stays in the Worker as a secret.
- **Only the scheduled handler normally calls NewsAPI:** 7 categories × 12 runs = 84 calls a day. The dotted line is the one exception, a category that has never been stored.
- **The Worker never downloads images.** It only builds `wsrv.nl` URLs; the browser fetches the resized images from `wsrv.nl` directly.

## Request handling

How the `fetch` handler answers a visitor's request, for example `GET /?category=sports&page=2`.

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser (news-feed block)
    participant W as Worker (fetch handler)
    participant KV as Workers KV (NEWS_CACHE)
    participant N as NewsAPI

    B->>W: GET /?category=sports&page=2 (Origin header)
    Note over W: CORS: echo the origin only if it is localhost,<br/>127.0.0.1, *.aem.page or *.aem.live

    alt Kill switch off (NEWS_ENABLED is not "true", or no NEWSAPI_KEY)
        W-->>B: 200, empty body
    else OPTIONS (preflight)
        W-->>B: 204 with CORS headers
    else Any method other than GET
        W-->>B: 405 { error: "Method not allowed" }
    else GET
        Note over W: Normalize input: unknown category becomes technology,<br/>country and q are ignored, page and pageSize are clamped
        W->>KV: get("us:sports")
        alt Key exists (normal case)
            KV-->>W: { articles, fetchedAt }
            Note over W: Older than 6 h: X-News-Cache STALE, stale true.<br/>Otherwise: HIT
        else Key never stored (first request after the first deploy)
            KV-->>W: null
            W->>N: GET top-headlines?country=us&category=sports&pageSize=100 (5 s timeout)
            alt NewsAPI answers
                N-->>W: articles
                Note over W: Drop removed or untitled articles,<br/>build wsrv.nl image URLs
                W->>KV: put("us:sports", { articles, fetchedAt })
                Note over W: X-News-Cache MISS. A failed write is logged,<br/>and the articles are still served
            else NewsAPI fails or times out
                N-->>W: error
                Note over W: Reason logged with console.error
                W-->>B: 502 { error: "Unable to fetch news" }
                Note over B,W: The request ends here
            end
        end
        Note over W: Slice the page (page 2, 8 per page)
        W-->>B: 200 { articles, totalResults, page, pageSize, totalPages, stale }<br/>with X-News-Cache and Cache-Control no-store
    end
```

## Scheduled refresh

What the Cron Trigger does every 2 hours.

```mermaid
sequenceDiagram
    autonumber
    participant C as Cron Trigger
    participant W as Worker (scheduled handler)
    participant N as NewsAPI
    participant KV as Workers KV (NEWS_CACHE)

    C->>W: scheduled() at 00:00, 02:00, … UTC
    alt Kill switch off
        Note over W: Log "skipping the scheduled refresh", no calls
    else Kill switch on
        loop For each of the 7 categories, one at a time
            W->>N: GET top-headlines?country=us&category=…&pageSize=100
            alt NewsAPI answers
                N-->>W: articles
                W->>KV: put("us:category", { articles, fetchedAt: now })
            else NewsAPI fails
                N-->>W: error
                Note over W: Log the error. The previous value stays in KV,<br/>and becomes STALE after 6 h without a refresh
            end
        end
        Note over W: Log "Scheduled refresh: n/7 categories updated"
    end
```

Each run makes at most 14 subrequests (7 NewsAPI fetches + 7 KV writes); the Workers Free plan allows 50 per invocation.
