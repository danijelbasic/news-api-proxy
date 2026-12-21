const ALLOWED_CATEGORIES = new Set(['business', 'entertainment', 'general', 'health', 'science', 'sports', 'technology']);

const ALLOWED_COUNTRIES = new Set(['us', 'gb', 'ca', 'au', 'in', 'de', 'fr', 'it', 'jp', 'br']);

const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const UPSTREAM_TIMEOUT_MS = 5000;
const memoryCache = new Map();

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

export default {
	async fetch(request, env) {
		const origin = request.headers.get('Origin') || '';
		const corsHeaders = getCorsHeaders(origin);

		// Handle the kill switch
		if (env.NEWS_ENABLED !== 'true' || !env.NEWSAPI_KEY) {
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
		const rawCountry = (url.searchParams.get('country') || 'us').toLowerCase().trim();
		const country = ALLOWED_COUNTRIES.has(rawCountry) ? rawCountry : 'us';
		const pageSize = Math.min(Math.max(Math.floor(Number(url.searchParams.get('pageSize'))) || 8, 1), 24);
		const page = Math.max(Math.floor(Number(url.searchParams.get('page'))) || 1, 1);

		// Cache by filter combo only — page & pageSize changes cost 0 NewsAPI requests
		const cacheKey = `${country}:${category}`;
		const cached = memoryCache.get(cacheKey);
		const now = Date.now();
		let articlesList;
		let cacheStatus = 'HIT';

		if (cached && now - cached.timestamp < CACHE_TTL_MS) {
			articlesList = cached.articles;
		} else {
			const upstream = new URL(env.NEWSAPI_URL);
			upstream.searchParams.set('country', country);
			upstream.searchParams.set('category', category);
			upstream.searchParams.set('pageSize', '60');

			try {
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
				articlesList = (data.articles || [])
					.filter((a) => a.title && a.title !== '[Removed]')
					.map((a) => ({
						title: a.title,
						description: a.description,
						url: a.url,
						...buildResponsiveImage(a.urlToImage),
						source: a.source?.name,
						publishedAt: a.publishedAt,
					}));

				memoryCache.set(cacheKey, { articles: articlesList, timestamp: now });
				cacheStatus = 'MISS';
			} catch (err) {
				console.error(`NewsAPI fetch failed for ${cacheKey}: ${err.message}${cached ? ' (serving stale cache)' : ''}`);
				if (cached) {
					articlesList = cached.articles;
					cacheStatus = 'STALE-FALLBACK';
				} else {
					return respond(corsHeaders, {
						status: 502,
						payload: { error: 'Unable to fetch news' },
					});
				}
			}
		}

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
				stale: cacheStatus === 'STALE-FALLBACK',
			},
			extraHeaders: { 'X-News-Cache': cacheStatus },
		});
	},
};
