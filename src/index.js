const ALLOWED_CATEGORIES = new Set([
	'business',
	'entertainment',
	'general',
	'health',
	'science',
	'sports',
	'technology',
]);

const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const memoryCache = new Map();

function getCorsHeaders(origin) {
	const isAllowed =
		!origin ||
		origin.startsWith('http://localhost:') ||
		origin.startsWith('http://127.0.0.1:') ||
		origin.endsWith('.aem.page') ||
		origin.endsWith('.aem.live');

	return {
		'Access-Control-Allow-Origin': isAllowed && origin ? origin : '*',
		'Access-Control-Allow-Methods': 'GET, OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type',
		Vary: 'Origin',
	};
}

function jsonResponse(payload, corsHeaders, cacheStatus) {
	return new Response(JSON.stringify(payload), {
		status: 200,
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control': 'no-store',
			'X-News-Cache': cacheStatus,
			...corsHeaders,
		},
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
	if (!rawUrl || !rawUrl.startsWith('http')) {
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
		if (env.NEWS_ENABLED !== "true" || !env.NEWSAPI_KEY) {
			return new Response(null, { status: 200, headers: corsHeaders });
		}

		if (request.method === 'OPTIONS') {
			return new Response(null, { status: 204, headers: corsHeaders });
		}

		if (request.method !== 'GET') {
			return new Response(JSON.stringify({ error: 'Method not allowed' }), {
				status: 405,
				headers: { 'Content-Type': 'application/json', ...corsHeaders },
			});
		}

		const url = new URL(request.url);
		const rawCategory = (url.searchParams.get('category') || 'technology').toLowerCase().trim();
		const category = ALLOWED_CATEGORIES.has(rawCategory) ? rawCategory : 'technology';
		const country = (url.searchParams.get('country') || 'us').toLowerCase().trim().slice(0, 2);
		const q = (url.searchParams.get('q') || '').toLowerCase().trim().slice(0, 50);
		const pageSize = Math.min(Math.max(Number(url.searchParams.get('pageSize')) || 8, 1), 24);
		const page = Math.max(Number(url.searchParams.get('page')) || 1, 1);

		// Cache by filter combo only — page & pageSize changes cost 0 NewsAPI requests
		const cacheKey = `${country}:${category}:${q}`;
		const cached = memoryCache.get(cacheKey);
		const now = Date.now();
		let articlesList;
		let cacheStatus = 'HIT';

		if (cached && now - cached.timestamp < CACHE_TTL_MS) {
			articlesList = cached.articles;
		} else {
			const upstream = new URL(env.NEWSAPI_URL);
			if (q) upstream.searchParams.set('q', q);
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
				if (cached) {
					articlesList = cached.articles;
					cacheStatus = 'STALE-FALLBACK';
				} else {
					return new Response(
						JSON.stringify({
							error: 'Unable to fetch news',
							details: err.message,
						}),
						{
							status: 502,
							headers: { 'Content-Type': 'application/json', ...corsHeaders },
						},
					);
				}
			}
		}

		const totalResults = articlesList.length;
		const totalPages = Math.max(1, Math.ceil(totalResults / pageSize));
		const safePage = Math.min(page, totalPages);
		const start = (safePage - 1) * pageSize;
		const paginatedArticles = articlesList.slice(start, start + pageSize);

		return jsonResponse(
			{
				articles: paginatedArticles,
				totalResults,
				page: safePage,
				pageSize,
				totalPages,
				stale: cacheStatus === 'STALE-FALLBACK',
			},
			corsHeaders,
			cacheStatus,
		);
	},
};
