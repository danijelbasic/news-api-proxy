const CATEGORIES = ['business', 'entertainment', 'general', 'health', 'science', 'sports', 'technology'];
const ALLOWED_CATEGORIES = new Set(CATEGORIES);

// NewsAPI's top-headlines endpoint only supports the US, so the country is fixed and the `country` query parameter is ignored.
const COUNTRY = 'us';

const UPSTREAM_TIMEOUT_MS = 5000;
// NewsAPI's maximum page size. One call costs the same whatever the size, so each refresh fetches as many articles as allowed.
const UPSTREAM_PAGE_SIZE = 100;
// The Cron Trigger refreshes every 2 hours; data older than this means several refreshes in a row failed.
const STALE_AFTER_MS = 6 * 60 * 60 * 1000;

function parseUrl(value) {
	try {
		return new URL(value);
	} catch {
		return null;
	}
}

function isAllowedOrigin(origin) {
	const url = parseUrl(origin);
	if (!url) return false;
	if (url.protocol === 'http:') {
		return url.hostname === 'localhost' || url.hostname === '127.0.0.1';
	}
	return url.protocol === 'https:' && (url.hostname.endsWith('.aem.page') || url.hostname.endsWith('.aem.live'));
}

// Allowed origins are echoed back. Any other origin (or none) gets no CORS headers,
// so browsers on other sites can't read the response.
function getCorsHeaders(origin) {
	if (!isAllowedOrigin(origin)) {
		return { Vary: 'Origin' };
	}
	return {
		'Access-Control-Allow-Origin': origin,
		'Access-Control-Allow-Methods': 'GET, OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type',
		Vary: 'Origin',
	};
}

function respond(corsHeaders, { status = 200, payload, extraHeaders = {} } = {}) {
	const headers = { 'Cache-Control': 'no-store', ...corsHeaders, ...extraHeaders };
	if (payload === undefined) {
		return new Response(null, { status, headers });
	}
	return new Response(JSON.stringify(payload), {
		status,
		headers: { 'Content-Type': 'application/json', ...headers },
	});
}

function buildWsrvUrl(rawUrl, width) {
	const height = Math.round((width * 9) / 16);
	const proxy = new URL('https://wsrv.nl');
	proxy.searchParams.set('url', rawUrl);
	proxy.searchParams.set('w', String(width));
	proxy.searchParams.set('h', String(height));
	proxy.searchParams.set('fit', 'cover'); // Crop cleanly to 16:9
	proxy.searchParams.set('output', 'webp'); // Modern compressed format
	proxy.searchParams.set('q', '80'); // 80% quality
	return proxy.toString();
}

function buildResponsiveImage(rawUrl) {
	const url = parseUrl(rawUrl);
	if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
		return { image: '', srcset: '' };
	}

	const url400 = buildWsrvUrl(rawUrl, 400);
	const url600 = buildWsrvUrl(rawUrl, 600);
	const url800 = buildWsrvUrl(rawUrl, 800);

	return {
		image: url800,
		srcset: `${url400} 400w, ${url600} 600w, ${url800} 800w`,
	};
}

function isEnabled(env) {
	return env.NEWS_ENABLED === 'true' && Boolean(env.NEWSAPI_KEY);
}

function cacheKey(category) {
	return `${COUNTRY}:${category}`;
}

async function fetchHeadlines(env, category) {
	const upstream = new URL(env.NEWSAPI_URL);
	upstream.searchParams.set('country', COUNTRY);
	upstream.searchParams.set('category', category);
	upstream.searchParams.set('pageSize', String(UPSTREAM_PAGE_SIZE));

	const res = await fetch(upstream.toString(), {
		headers: {
			'X-Api-Key': env.NEWSAPI_KEY,
			Accept: 'application/json',
			'User-Agent': 'AEM-Edge-Delivery-Demo/1.0',
		},
		signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
	});

	if (!res.ok) {
		const errBody = await res.json().catch(() => ({}));
		throw new Error(errBody.message || `NewsAPI HTTP ${res.status}`);
	}

	const data = await res.json();
	return (data.articles || [])
		.filter((a) => a.title && a.title !== '[Removed]')
		.map((a) => ({
			title: a.title,
			description: a.description,
			url: a.url,
			...buildResponsiveImage(a.urlToImage),
			source: a.source?.name,
			publishedAt: a.publishedAt,
		}));
}

// Fetches one category and stores it in KV. Keys have no expiry: a failed refresh leaves the last good value in place.
async function refreshCategory(env, category) {
	const entry = { articles: await fetchHeadlines(env, category), fetchedAt: Date.now() };
	await env.NEWS_CACHE.put(cacheKey(category), JSON.stringify(entry));
	return entry;
}

export default {
	async fetch(request, env) {
		const origin = request.headers.get('Origin') || '';
		const corsHeaders = getCorsHeaders(origin);

		// Handle the kill switch
		if (!isEnabled(env)) {
			return respond(corsHeaders);
		}

		if (request.method === 'OPTIONS') {
			return respond(corsHeaders, { status: 204 });
		}

		if (request.method !== 'GET') {
			return respond(corsHeaders, { status: 405, payload: { error: 'Method not allowed' } });
		}

		const url = new URL(request.url);
		const rawCategory = (url.searchParams.get('category') || 'technology').toLowerCase().trim();
		const category = ALLOWED_CATEGORIES.has(rawCategory) ? rawCategory : 'technology';
		const pageSize = Math.min(Math.max(Math.floor(Number(url.searchParams.get('pageSize'))) || 8, 1), 24);
		const page = Math.max(Math.floor(Number(url.searchParams.get('page'))) || 1, 1);

		// Requests only read KV; the Cron Trigger keeps it fresh. page & pageSize cost no NewsAPI calls.
		let entry = await env.NEWS_CACHE.get(cacheKey(category), { type: 'json' });
		let cacheStatus;

		if (entry) {
			cacheStatus = Date.now() - entry.fetchedAt > STALE_AFTER_MS ? 'STALE' : 'HIT';
		} else {
			// When the new version is first deployed, KV is empty, and the cron won't run for a while.
			// Fetching a category on its first request covers that gap.
			try {
				const articles = await fetchHeadlines(env, category);
				entry = { articles, fetchedAt: Date.now() };
				cacheStatus = 'MISS';
			} catch (err) {
				console.error(`NewsAPI fetch failed for ${cacheKey(category)}: ${err.message}`);
				return respond(corsHeaders, {
					status: 502,
					payload: { error: 'Unable to fetch news' },
				});
			}
			try {
				await env.NEWS_CACHE.put(cacheKey(category), JSON.stringify(entry));
			} catch (err) {
				// KV allows 1 write per second per key; a concurrent seed may have won. The fetched data is still served.
				console.error(`KV write failed for ${cacheKey(category)}: ${err.message}`);
			}
		}

		const articlesList = entry.articles;
		const totalResults = articlesList.length;
		const totalPages = Math.max(1, Math.ceil(totalResults / pageSize));
		const safePage = Math.min(page, totalPages);
		const start = (safePage - 1) * pageSize;
		const paginatedArticles = articlesList.slice(start, start + pageSize);

		return respond(corsHeaders, {
			payload: {
				articles: paginatedArticles,
				totalResults,
				page: safePage,
				pageSize,
				totalPages,
				stale: cacheStatus === 'STALE',
			},
			extraHeaders: { 'X-News-Cache': cacheStatus },
		});
	},

	// Cron Trigger: refresh every category in turn. 7 NewsAPI calls + 7 KV writes = 14 subrequests (Free plan limit: 50).
	async scheduled(controller, env) {
		if (!isEnabled(env)) {
			console.log('Kill switch is off: skipping the scheduled refresh');
			return;
		}

		const failed = [];
		for (const category of CATEGORIES) {
			try {
				await refreshCategory(env, category);
			} catch (err) {
				failed.push(category);
				console.error(`Refresh failed for ${cacheKey(category)}: ${err.message} (keeping the previous value)`);
			}
		}
		console.log(`Scheduled refresh: ${CATEGORIES.length - failed.length}/${CATEGORIES.length} categories updated`);
	},
};
