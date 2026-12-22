import { createExecutionContext, createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';

const BASE = 'https://worker.example';
const TEST_ENV = { ...env, NEWSAPI_KEY: 'test-key', NEWS_ENABLED: 'true' };
const SIX_HOURS = 6 * 60 * 60 * 1000;
const CATEGORIES = ['business', 'entertainment', 'general', 'health', 'science', 'sports', 'technology'];
const AEM_ORIGIN = 'https://main--site--org.aem.live';

let fetchSpy;
let errorSpy;
let logSpy;

function makeArticles(n, overrides = {}) {
	return Array.from({ length: n }, (_, i) => ({
		title: `Title ${i}`,
		description: `Description ${i}`,
		url: `https://news.example/${i}`,
		urlToImage: `https://img.example/${i}.jpg`,
		source: { name: 'Example' },
		publishedAt: '2026-12-21T00:00:00Z',
		...overrides[i],
	}));
}

function upstreamOk(articles) {
	return new Response(JSON.stringify({ status: 'ok', totalResults: articles.length, articles }), {
		headers: { 'Content-Type': 'application/json' },
	});
}

function call(path = '/', init = {}, workerEnv = TEST_ENV) {
	return worker.fetch(new Request(`${BASE}${path}`, init), workerEnv);
}

function upstreamUrl(n = 0) {
	return new URL(fetchSpy.mock.calls[n][0]);
}

function runCron(workerEnv = TEST_ENV) {
	return worker.scheduled(createScheduledController({ cron: '0 */2 * * *' }), workerEnv, createExecutionContext());
}

function readKv(category = 'technology') {
	return env.NEWS_CACHE.get(`us:${category}`, { type: 'json' });
}

beforeEach(async () => {
	// Every test starts with an empty KV cache.
	await Promise.all(CATEGORIES.map((c) => env.NEWS_CACHE.delete(`us:${c}`)));
	fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => upstreamOk(makeArticles(20)));
	// Silences the Worker's error logging and lets tests assert on it.
	errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('kill switch', () => {
	// Anything other than exactly the string 'true' switches the Worker off.
	it.each([
		['NEWS_ENABLED is "false"', { ...TEST_ENV, NEWS_ENABLED: 'false' }],
		['NEWS_ENABLED is "TRUE" (case matters)', { ...TEST_ENV, NEWS_ENABLED: 'TRUE' }],
		['NEWS_ENABLED is " true" (no trimming)', { ...TEST_ENV, NEWS_ENABLED: ' true' }],
		['NEWS_ENABLED is "1"', { ...TEST_ENV, NEWS_ENABLED: '1' }],
		['NEWS_ENABLED is an empty string', { ...TEST_ENV, NEWS_ENABLED: '' }],
		['NEWS_ENABLED is the boolean true, not a string', { ...TEST_ENV, NEWS_ENABLED: true }],
		['NEWS_ENABLED is missing', { ...TEST_ENV, NEWS_ENABLED: undefined }],
		['NEWSAPI_KEY is missing', { ...TEST_ENV, NEWSAPI_KEY: undefined }],
		['NEWSAPI_KEY is an empty string', { ...TEST_ENV, NEWSAPI_KEY: '' }],
	])('returns an empty 200 without calling upstream when %s', async (_, workerEnv) => {
		const res = await call('/', { headers: { Origin: AEM_ORIGIN } }, workerEnv);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe('');
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe(AEM_ORIGIN);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	// The switch is checked before OPTIONS handling, so a preflight gets 200 instead of 204.
	// Browsers accept any 2xx preflight, so the CORS headers are what matter.
	it('answers OPTIONS with an empty 200 and CORS headers while switched off', async () => {
		const origin = AEM_ORIGIN;
		const res = await call('/', { method: 'OPTIONS', headers: { Origin: origin } }, { ...TEST_ENV, NEWS_ENABLED: 'false' });
		expect(res.status).toBe(200);
		expect(await res.text()).toBe('');
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe(origin);
		expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET, OPTIONS');
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

describe('methods and CORS', () => {
	it('answers OPTIONS with 204 and CORS headers', async () => {
		const res = await call('/', { method: 'OPTIONS', headers: { Origin: AEM_ORIGIN } });
		expect(res.status).toBe(204);
		expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET, OPTIONS');
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('rejects other methods with a 405 JSON error', async () => {
		const res = await call('/', { method: 'POST' });
		expect(res.status).toBe(405);
		expect(res.headers.get('Content-Type')).toBe('application/json');
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		expect(await res.json()).toEqual({ error: 'Method not allowed' });
	});

	it.each([
		'https://main--site--org.aem.live',
		'https://main--site--org.aem.page',
		'http://localhost:3000',
		'http://localhost',
		'http://127.0.0.1:3000',
	])('echoes the allowed origin %s', async (origin) => {
		const res = await call('/', { method: 'OPTIONS', headers: { Origin: origin } });
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe(origin);
		expect(res.headers.get('Vary')).toBe('Origin');
	});

	it('sends CORS headers on GET responses too', async () => {
		const res = await call('/', { headers: { Origin: AEM_ORIGIN } });
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe(AEM_ORIGIN);
	});

	it.each([
		['another site', 'https://other.example'],
		['a lookalike suffix', 'https://evilaem.live'],
		['an AEM name inside another domain', 'https://site.aem.live.evil.example'],
		['an AEM host over plain http', 'http://main--site--org.aem.live'],
		['localhost over https', 'https://localhost:3000'],
		['the opaque "null" origin', 'null'],
	])('sends no CORS headers to %s', async (_, origin) => {
		const res = await call('/', { method: 'OPTIONS', headers: { Origin: origin } });
		expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
		expect(res.headers.get('Access-Control-Allow-Methods')).toBeNull();
		expect(res.headers.get('Vary')).toBe('Origin');
	});

	it('still serves the data to callers without an Origin, just without CORS headers', async () => {
		const res = await call('/');
		expect(res.status).toBe(200);
		expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
		expect((await res.json()).articles).toHaveLength(8);
	});
});

describe('upstream request', () => {
	it('uses defaults and sends the API key', async () => {
		await call('/');
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const url = upstreamUrl();
		expect(`${url.origin}${url.pathname}`).toBe(env.NEWSAPI_URL);
		expect(url.searchParams.get('country')).toBe('us');
		expect(url.searchParams.get('category')).toBe('technology');
		expect(url.searchParams.get('pageSize')).toBe('100');
		expect(url.searchParams.has('q')).toBe(false);
		const init = fetchSpy.mock.calls[0][1];
		expect(init.headers['X-Api-Key']).toBe('test-key');
		expect(init.signal).toBeInstanceOf(AbortSignal);
	});

	it('passes an allowed category through, normalized', async () => {
		await call('/?category=%20Sports%20');
		expect(upstreamUrl().searchParams.get('category')).toBe('sports');
	});

	it('falls back to technology for a category outside the allowlist', async () => {
		await call('/?category=politics');
		expect(upstreamUrl().searchParams.get('category')).toBe('technology');
	});

	it('ignores country: always fetches us and shares the us cache entry', async () => {
		await call('/?country=gb');
		expect(upstreamUrl().searchParams.get('country')).toBe('us');
		const res = await call('/?country=de');
		expect(res.headers.get('X-News-Cache')).toBe('HIT');
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it('ignores q: it is not forwarded and does not create a new cache entry', async () => {
		await call('/');
		const res = await call('/?q=anything');
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(res.headers.get('X-News-Cache')).toBe('HIT');
	});
});

describe('transformation', () => {
	it('drops untitled and [Removed] articles and builds wsrv image URLs', async () => {
		fetchSpy.mockResolvedValueOnce(upstreamOk(makeArticles(4, { 1: { title: '[Removed]' }, 2: { title: null }, 3: { urlToImage: null } })));
		const body = await (await call('/')).json();

		expect(body.totalResults).toBe(2);
		const [first, last] = body.articles;
		expect(first).toEqual({
			title: 'Title 0',
			description: 'Description 0',
			url: 'https://news.example/0',
			image: expect.any(String),
			srcset: expect.any(String),
			source: 'Example',
			publishedAt: '2026-12-21T00:00:00Z',
		});

		const image = new URL(first.image);
		expect(image.origin).toBe('https://wsrv.nl');
		expect(Object.fromEntries(image.searchParams)).toEqual({
			url: 'https://img.example/0.jpg',
			w: '800',
			h: '450',
			fit: 'cover',
			output: 'webp',
			q: '80',
		});
		expect(first.srcset.split(', ').map((s) => s.split(' ')[1])).toEqual(['400w', '600w', '800w']);
		expect(first.srcset).toContain('w=600&h=338');

		expect(last.image).toBe('');
		expect(last.srcset).toBe('');
	});

	it.each([
		['an empty string', ''],
		['a relative path', '/images/a.jpg'],
		['a protocol-relative URL', '//img.example/a.jpg'],
		['a non-http scheme', 'data:image/png;base64,AAAA'],
		['a scheme that only starts with "http"', 'httpx://img.example/a.jpg'],
	])('leaves the image empty for %s', async (_, urlToImage) => {
		fetchSpy.mockResolvedValueOnce(upstreamOk(makeArticles(1, { 0: { urlToImage } })));
		const [article] = (await (await call('/')).json()).articles;
		expect(article.image).toBe('');
		expect(article.srcset).toBe('');
	});

	it('accepts plain http image URLs', async () => {
		fetchSpy.mockResolvedValueOnce(upstreamOk(makeArticles(1, { 0: { urlToImage: 'http://img.example/a.jpg' } })));
		const [article] = (await (await call('/')).json()).articles;
		expect(new URL(article.image).searchParams.get('url')).toBe('http://img.example/a.jpg');
	});
});

describe('pagination', () => {
	it('returns page 1 of 8 by default', async () => {
		const body = await (await call('/')).json();
		expect(body).toMatchObject({ totalResults: 20, page: 1, pageSize: 8, totalPages: 3, stale: false });
		expect(body.articles.map((a) => a.title)).toEqual(makeArticles(8).map((a) => a.title));
	});

	it('slices the requested page', async () => {
		const body = await (await call('/?page=3&pageSize=8')).json();
		expect(body.page).toBe(3);
		expect(body.articles.map((a) => a.title)).toEqual(['Title 16', 'Title 17', 'Title 18', 'Title 19']);
	});

	it.each([
		['0', 8],
		['-5', 1],
		['abc', 8],
		['100', 24],
		['2.9', 2],
	])('turns pageSize=%s into %i', async (raw, expected) => {
		const body = await (await call(`/?pageSize=${raw}`)).json();
		expect(body.pageSize).toBe(expected);
		expect(body.articles).toHaveLength(Math.min(expected, 20));
	});

	it.each([
		['0', 1],
		['-1', 1],
		['1.9', 1],
		['99', 3],
	])('turns page=%s into %i', async (raw, expected) => {
		const body = await (await call(`/?page=${raw}`)).json();
		expect(body.page).toBe(expected);
	});

	it('reports one empty page when upstream has no articles', async () => {
		fetchSpy.mockResolvedValueOnce(upstreamOk([]));
		const body = await (await call('/')).json();
		expect(body).toMatchObject({ articles: [], totalResults: 0, page: 1, totalPages: 1 });
	});
});

describe('caching (request path)', () => {
	it('seeds an empty key with one fetch (MISS), then HITs from KV for any page', async () => {
		const first = await call('/');
		expect(first.headers.get('X-News-Cache')).toBe('MISS');
		expect(first.headers.get('Cache-Control')).toBe('no-store');
		expect((await readKv()).articles).toHaveLength(20);

		const second = await call('/?page=2&pageSize=4');
		expect(second.headers.get('X-News-Cache')).toBe('HIT');
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it('caches each category separately', async () => {
		await call('/?category=technology');
		await call('/?category=health');
		await call('/?category=health');
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});

	it('never calls upstream once a key exists, however old it is', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
		await call('/');

		vi.setSystemTime(Date.now() + 7 * 24 * 60 * 60 * 1000);
		await call('/');
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it('marks data older than 6 hours as stale, without fetching', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
		await call('/');

		vi.setSystemTime(Date.now() + SIX_HOURS);
		const fresh = await call('/');
		expect(fresh.headers.get('X-News-Cache')).toBe('HIT');
		expect((await fresh.json()).stale).toBe(false);

		vi.setSystemTime(Date.now() + 1);
		const stale = await call('/');
		expect(stale.headers.get('X-News-Cache')).toBe('STALE');
		const body = await stale.json();
		expect(body.stale).toBe(true);
		expect(body.articles).toHaveLength(8);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it('still serves the seeded data when the KV write fails', async () => {
		const failingKv = {
			get: (...args) => env.NEWS_CACHE.get(...args),
			put: vi.fn().mockRejectedValue(new Error('KV PUT failed: 429 Too Many Requests')),
		};
		const res = await call('/', {}, { ...TEST_ENV, NEWS_CACHE: failingKv });
		expect(res.status).toBe(200);
		expect(res.headers.get('X-News-Cache')).toBe('MISS');
		expect((await res.json()).articles).toHaveLength(8);
		expect(errorSpy).toHaveBeenCalledWith('KV write failed for us:technology: KV PUT failed: 429 Too Many Requests');
	});
});

describe('scheduled refresh', () => {
	it('fetches every category once and writes each to KV', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
		await runCron();

		expect(fetchSpy).toHaveBeenCalledTimes(7);
		expect(fetchSpy.mock.calls.map((c) => new URL(c[0]).searchParams.get('category')).sort()).toEqual(CATEGORIES);
		expect(fetchSpy.mock.calls.every((c) => new URL(c[0]).searchParams.get('country') === 'us')).toBe(true);
		for (const category of CATEGORIES) {
			const entry = await readKv(category);
			expect(entry.articles).toHaveLength(20);
			expect(entry.fetchedAt).toBe(Date.parse('2026-12-21T10:00:00Z'));
		}
		expect(logSpy).toHaveBeenCalledWith('Scheduled refresh: 7/7 categories updated');
	});

	it('lets requests read the refreshed data without calling upstream', async () => {
		await runCron();
		fetchSpy.mockClear();

		for (const category of CATEGORIES) {
			const res = await call(`/?category=${category}`);
			expect(res.headers.get('X-News-Cache')).toBe('HIT');
		}
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('updates the stored data on the next run', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
		await runCron();

		vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));
		fetchSpy.mockImplementation(async () => upstreamOk(makeArticles(5)));
		await runCron();

		const entry = await readKv();
		expect(entry.articles).toHaveLength(5);
		expect(entry.fetchedAt).toBe(Date.parse('2026-12-21T12:00:00Z'));
	});

	it('keeps the previous value for a category that fails, and updates the rest', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
		await runCron();

		vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));
		fetchSpy.mockImplementation(async (input) =>
			new URL(input).searchParams.get('category') === 'sports'
				? new Response(JSON.stringify({ message: 'Too many requests' }), { status: 429 })
				: upstreamOk(makeArticles(5)),
		);
		await runCron();

		const sports = await readKv('sports');
		expect(sports.articles).toHaveLength(20);
		expect(sports.fetchedAt).toBe(Date.parse('2026-12-21T10:00:00Z'));
		expect((await readKv('health')).articles).toHaveLength(5);
		expect(errorSpy).toHaveBeenCalledWith('Refresh failed for us:sports: Too many requests (keeping the previous value)');
		expect(logSpy).toHaveBeenCalledWith('Scheduled refresh: 6/7 categories updated');
	});

	it.each([
		['NEWS_ENABLED is not "true"', { ...TEST_ENV, NEWS_ENABLED: 'false' }],
		['NEWSAPI_KEY is missing', { ...TEST_ENV, NEWSAPI_KEY: undefined }],
	])('skips the refresh when %s', async (_, workerEnv) => {
		await runCron(workerEnv);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(await readKv()).toBeNull();
		expect(logSpy).toHaveBeenCalledWith('Kill switch is off: skipping the scheduled refresh');
	});
});

describe('upstream failures while seeding', () => {
	it('returns a generic 502 and logs the NewsAPI error message when nothing is cached', async () => {
		fetchSpy.mockResolvedValueOnce(
			new Response(JSON.stringify({ status: 'error', code: 'rateLimited', message: 'Too many requests' }), { status: 429 }),
		);
		const res = await call('/');
		expect(res.status).toBe(502);
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		expect(await res.json()).toEqual({ error: 'Unable to fetch news' });
		expect(errorSpy).toHaveBeenCalledWith('NewsAPI fetch failed for us:technology: Too many requests');
	});

	it('logs the HTTP status when the error body is not JSON', async () => {
		fetchSpy.mockResolvedValueOnce(new Response('Bad Gateway', { status: 503 }));
		expect(await (await call('/')).json()).toEqual({ error: 'Unable to fetch news' });
		expect(errorSpy).toHaveBeenCalledWith('NewsAPI fetch failed for us:technology: NewsAPI HTTP 503');
	});

	it('returns 502 when the upstream call times out', async () => {
		fetchSpy.mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
		const res = await call('/');
		expect(res.status).toBe(502);
		expect(await res.json()).toEqual({ error: 'Unable to fetch news' });
		expect(errorSpy).toHaveBeenCalledWith('NewsAPI fetch failed for us:technology: The operation was aborted due to timeout');
	});

	it('does not cache a failure', async () => {
		fetchSpy.mockRejectedValueOnce(new Error('network down'));
		expect((await call('/')).status).toBe(502);
		expect((await call('/')).headers.get('X-News-Cache')).toBe('MISS');
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(await readKv()).not.toBeNull();
	});
});
