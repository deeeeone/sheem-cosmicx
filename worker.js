/**
 * CosmicX for Sheem - plays lossless tracks (Apple Music ALAC / FLAC) by
 * matching a Deezer track to a YouTube video, then asking CosmicX for the
 * lossless master behind that video.
 *
 * Flow: search YouTube Music for the song, match it like the YouTube addon,
 * take its videoId, POST a stream-ticket to api.cosmicx.fun, then hand Sheem
 * a /s/<sid> URL on THIS worker that proxies the audio with the Origin header
 * CosmicX requires.
 *
 * The routing and matching below are adapted from the Sheem addon kit
 * (MIT License, Copyright (c) 2026 The Sheem authors), kept inline so this
 * single file is the whole addon and can be read on its own.
 */

const PROTOCOL = 1;
const HEADERS = { 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' };
const reply = (body, status = 200, cache = 'no-store') => new Response(JSON.stringify(body), {
	status,
	headers: { ...HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': cache }
});

/** Throw this from a handler to answer with a status, e.g. new Failed(401, 'Wrong password'). */
class Failed extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

const number = (v) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** Read the song Sheem is asking about. */
function wanted(q) {
	return {
		id: q.get('id') || undefined,
		isrc: q.get('isrc')?.toUpperCase() || undefined,
		deezer: q.get('deezer') || undefined,
		title: q.get('title') ?? '',
		artists: q.getAll('artist').filter(Boolean),
		album: q.get('album') || undefined,
		duration: number(q.get('duration')),
		track: number(q.get('track')),
		disc: number(q.get('disc')),
		year: number(q.get('year')),
		explicit: q.has('explicit') ? q.get('explicit') === '1' : undefined
	};
}

/* ---- Matching, adapted from the Sheem addon kit (MIT, Copyright (c) 2026 The Sheem authors). ---- */

/** Letters and digits only, no accents, lower case. Works for any script. */
const plain = (s) => (s ?? '')
	.normalize('NFKD')
	.replace(/\p{M}/gu, '')
	.toLowerCase()
	.replace(/&/g, ' and ')
	.replace(/['\p{Pf}`]/gu, '')
	.replace(/[^\p{L}\p{N}]+/gu, ' ')
	.trim();

const VERSIONS = {
	live: /\blive\b/,
	remix: /\b(re)?mix(ed)?\b/,
	acoustic: /\bacoustic\b/,
	instrumental: /\binstrumental\b/,
	karaoke: /\bkaraoke\b/,
	demo: /\bdemo\b/,
	slowed: /\bslowed\b/,
	sped: /\b(sped|speed) up\b/,
	cover: /\bcover\b/,
	acapella: /\ba ?cappella\b|\bacapella\b/,
	orchestral: /\borchestral\b/
};
const NOISE = new RegExp(
	'\\b(feat|ft|featuring|with|remaster(ed)?|deluxe|expanded|anniversary|explicit|clean|bonus' +
	'|album version|single version|original mix|stereo|mono|from|official|lyrics|visualizer)\\b',
	'i'
);

const people = (list) => new Set((list ?? [])
	.flatMap((a) => [a, ...a.split(/\s*(?:,|;|\/|&|\bfeat\.?|\bft\.?|\bx\b|\band\b)\s*/i)])
	.map(plain)
	.filter(Boolean));

function stripArtist(title, artists) {
	const dash = title.lastIndexOf(' - ');
	if (dash > 0) {
		const left = title.slice(0, dash);
		const right = title.slice(dash + 3);
		const leftPeople = people([left]);
		const wantPeople = people(artists);
		if (wantPeople.size && [...wantPeople].every((a) => leftPeople.has(a))) return right;
		if (leftPeople.size && [...leftPeople].every((a) => wantPeople.has(a))) return right;
	}
	const t = plain(title);
	for (const a of artists ?? []) {
		const p = plain(a);
		if (!p || p === t) continue;
		const m = new RegExp('^' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=[^\\p{L}\\p{N}]|$)', 'u').exec(t);
		if (m) return title.slice(m[0].length).trim();
	}
	return title;
}

function parse(title, wantArtists = []) {
	const extra = [];
	let core = (title ?? '').replace(/\s*[([]([^)\]]*)[)\]]/g, (all, inner) => {
		const p = plain(inner);
		if (NOISE.test(inner) || Object.values(VERSIONS).some((r) => r.test(p))) {
			extra.push(inner);
			return ' ';
		}
		return all;
	});
	core = core.replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/i, '');
	core = core.replace(/\s+-\s+([^-]+)$/, (all, tail) => {
		const p = plain(tail);
		if (NOISE.test(tail) || Object.values(VERSIONS).some((r) => r.test(p))) {
			extra.push(tail);
			return '';
		}
		return all;
	});
	core = stripArtist(core, wantArtists);
	const tail = plain(extra.join(' ')).replace(/\boriginal mix\b/, '');
	return {
		core: plain(core) || plain(title),
		versions: Object.keys(VERSIONS).filter((k) => VERSIONS[k].test(tail)).join()
	};
}

function match(want, candidates) {
	const code = (s) => String(s).replace(/[^a-z0-9]/gi, '').toUpperCase();
	if (want.isrc) {
		const hit = candidates.find((c) => [c.isrc].flat().some((x) => x && code(x) === code(want.isrc)));
		if (hit) return hit;
	}
	const w = parse(want.title, want.artists), who = people(want.artists), album = parse(want.album).core;
	// YouTube videos often run longer than the studio track.
	const maxOff = want.duration ? Math.max(8, want.duration * 0.12) : null;
	let best = null, top = 0;
	for (const c of candidates) {
		const p = parse(c.title, want.artists);
		if (!w.core || p.versions !== w.versions) continue;
		const coreMatch = p.core === w.core
			|| (w.core.length >= 4 && p.core.startsWith(w.core + ' '))
			|| (p.core.length >= 4 && w.core.startsWith(p.core + ' '));
		if (!coreMatch) continue;
		if (who.size && ![...people(c.artists)].some((a) => who.has(a))) continue;
		const off = want.duration && c.duration ? Math.abs(want.duration - c.duration) : null;
		if (off !== null && maxOff !== null && off > maxOff) continue;
		const score = 1
			+ (album && parse(c.album).core === album ? 3 : 0)
			+ (off === null ? 0 : Math.max(0, 2 - off / 8))
			+ (plain(c.title) === plain(want.title) ? 1 : 0)
			+ (p.core === w.core ? 2 : 0);
		if (score > top) {
			top = score;
			best = c;
		}
	}
	return best;
}

/* ---- YouTube search (InnerTube) to get a videoId ---- */

const UA_WEB = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CTX_WEB = { client: { clientName: 'WEB', clientVersion: '2.20241201.01.00', hl: 'en', gl: 'US', clientScreen: 'EMBED' } };
const DEEZER = 'https://api.deezer.com';

async function postJson(url, body, ua = UA_WEB) {
	let res;
	try {
		res = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'User-Agent': ua,
				'Accept': '*/*',
				'Accept-Language': 'en-US,en;q=0.9',
				'Origin': 'https://music.youtube.com',
				'Referer': 'https://music.youtube.com/'
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(10000)
		});
	} catch {
		throw new Failed(502, 'YouTube did not answer');
	}
	if (!res.ok) throw new Failed(502, `YouTube answered ${res.status}`);
	return res.json();
}

async function getJson(url) {
	let res;
	try {
		res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': UA_WEB }, signal: AbortSignal.timeout(8000) });
	} catch {
		throw new Failed(502, 'Lookup service did not answer');
	}
	if (!res.ok) return null;
	return res.json();
}

async function ytSearch(query, limit = 10) {
	let data;
	try {
		data = await postJson('https://music.youtube.com/youtubei/v1/search?prettyPrint=false', { context: CTX_WEB, query });
	} catch (e) {
		if (!(e instanceof Failed) || e.status !== 502) throw e;
		data = await postJson('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', { context: CTX_WEB, query });
	}
	const vids = [];
	const walk = (node) => {
		if (!node) return;
		if (typeof node === 'object') {
			if (node.videoRenderer) {
				const v = node.videoRenderer;
				const title = (v.title?.runs ?? []).map((r) => r.text).join('');
				const artistText = v.shortBylineText ?? v.ownerText ?? v.longBylineText;
				const artists = (artistText?.runs ?? []).map((r) => r.text).filter(Boolean);
				const length = v.lengthText?.simpleText ?? '';
				vids.push({
					id: String(v.videoId),
					title,
					artists,
					duration: length ? Math.round(parseFloat(length.split(':').reduce((a, b) => a * 60 + parseFloat(b), 0))) : undefined
				});
			}
			for (const val of Object.values(node)) walk(val);
		} else if (Array.isArray(node)) {
			for (const item of node) walk(item);
		}
	};
	walk(data);
	return vids.slice(0, limit);
}

async function resolveWant(want) {
	if (!want.deezer) return want;
	const dz = await getJson(`${DEEZER}/track/${encodeURIComponent(want.deezer)}`).catch(() => null);
	if (!dz || dz.error) return want;
	return {
		...want,
		title: want.title || dz.title || '',
		artists: want.artists?.length ? want.artists : [dz.artist?.name].filter(Boolean),
		album: want.album || dz.album?.title,
		duration: want.duration || dz.duration,
		isrc: want.isrc || dz.isrc
	};
}

/** Find the YouTube video that is the same recording, return its id. */
async function findVideoId(want) {
	const title = parse(want.title, want.artists).core;
	if (!title) return null;
	const queries = [[title, want.artists?.[0]].filter(Boolean).join(' '), title];
	for (const query of [...new Set(queries)]) {
		const found = match(want, await ytSearch(query));
		if (found?.id) return found.id;
	}
	return null;
}

/* ---- CosmicX ---- */

const CX_API = 'https://api.cosmicx.fun';
const CX_ORIGIN = 'https://music.cosmicx.fun';

/** Ask CosmicX for a stream ticket; returns {sid, expiresAt, ready, format}. */
async function cxTicket(videoId, want) {
	const body = {
		videoId,
		quality: 'high',
		format: 'flac',
		source: 'apple',
		appleQuality: 'alac',
		title: want.title,
		artist: want.artists?.[0]
	};
	let res;
	try {
		res = await fetch(`${CX_API}/api/stream-ticket`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Accept': 'application/json',
				'User-Agent': UA_WEB,
				'Origin': CX_ORIGIN,
				'Referer': `${CX_ORIGIN}/`
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(20000)
		});
	} catch {
		throw new Failed(502, 'CosmicX did not answer');
	}
	if (!res.ok) throw new Failed(502, `CosmicX answered ${res.status}`);
	return res.json();
}

/** Try alternate sources when Apple has no lossless master. */
async function cxTicketSource(videoId, source) {
	const body = { videoId, quality: 'high', format: 'flac', source, title: '', artist: '' };
	try {
		const res = await fetch(`${CX_API}/api/stream-ticket`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Accept': 'application/json',
				'User-Agent': UA_WEB,
				'Origin': CX_ORIGIN,
				'Referer': `${CX_ORIGIN}/`
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(20000)
		});
		if (!res.ok) return null;
		return await res.json();
	} catch {
		return null;
	}
}

/* ---- Web server ---- */

const manifest = {
	id: 'com.deeeeone.cosmicx',
	name: 'CosmicX',
	version: '1.0.0',
	description: 'Play lossless tracks via CosmicX (Apple Music ALAC), matched by Deezer track',
	resources: ['stream']
};

async function handleStream(origin, u) {
	const w = await resolveWant(wanted(u.searchParams));
	if (!w.title) return reply({ streams: [] });
	const videoId = await findVideoId(w);
	if (!videoId) return reply({ streams: [] });

	// Primary: Apple Music lossless.
	let ticket = await cxTicket(videoId, w).catch(() => null);
	const streams = [];
	const push = (t, label) => {
		if (t?.sid && t.expiresAt) {
			streams.push({
				url: `${origin}/s?sid=${encodeURIComponent(t.sid)}&e=${t.expiresAt}`,
				format: t.format === 'alac' ? 'alac' : 'flac',
				bitrate: label === 'ALAC' ? 1411 : undefined,
				label,
				expires: t.expiresAt
			});
		}
	};
	if (ticket?.ready) push(ticket, 'ALAC');

	// Fallbacks for tracks without an Apple lossless master.
	if (!streams.length) {
		for (const source of ['lucida', 'cache']) {
			const t = await cxTicketSource(videoId, source);
			if (t?.ready) { push(t, source === 'lucida' ? 'Lucida' : 'Cache'); break; }
		}
	}
	return reply({ streams });
}

/** Proxy /s/<sid> to CosmicX with the Origin header it requires.
 *  Forwards Range so seeking works. */
async function handleMedia(request, u) {
	const sid = u.searchParams.get('sid');
	if (!sid || !/^[A-Za-z0-9_-]{10,200}$/.test(sid)) return reply({ error: 'Bad sid' }, 400);
	const range = request.headers.get('range');
	const headers = { 'User-Agent': UA_WEB, 'Origin': CX_ORIGIN, 'Referer': `${CX_ORIGIN}/` };
	if (range) headers['Range'] = range;
	let res;
	try {
		res = await fetch(`${CX_API}/api/s/${encodeURIComponent(sid)}`, {
			headers,
			signal: AbortSignal.timeout(30000)
		});
	} catch {
		return reply({ error: 'CosmicX stream failed' }, 502);
	}
	if (!res.ok) {
		const text = await res.text().catch(() => '');
		return reply({ error: text || `CosmicX answered ${res.status}` }, res.status === 404 ? 404 : 502);
	}
	// Stream the body straight through, preserving audio headers and range.
	const out = new Headers(HEADERS);
	for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
		const v = res.headers.get(h);
		if (v) out.set(h, v);
	}
	if (!out.has('content-type')) out.set('content-type', 'audio/flac');
	return new Response(res.body, { status: res.status, headers: out });
}

export default {
	async fetch(request) {
		if (request.method === 'OPTIONS') {
			return new Response(null, {
				status: 204,
				headers: {
					...HEADERS,
					'access-control-allow-methods': 'GET',
					'access-control-allow-headers': '*',
					'access-control-allow-private-network': 'true',
					'access-control-max-age': '86400'
				}
			});
		}
		if (request.method !== 'GET') return reply({ error: 'Only GET' }, 405);
		const url = new URL(request.url);
		const origin = url.origin;
		try {
			const parts = url.pathname.split('/').filter(Boolean);
			const last = parts.at(-1) ?? '';
			if (last === 'manifest.json') {
				return reply({ sheem: PROTOCOL, ...manifest }, 200, 'private, max-age=300');
			}
			if (last === 'stream') {
				return await handleStream(origin, url);
			}
			if (last === 's') {
				return await handleMedia(request, url);
			}
			return reply({ error: 'Not found' }, 404);
		} catch (e) {
			if (e instanceof Failed) return reply({ error: e.message }, e.status);
			console.error(e);
			return reply({ error: 'Something went wrong in this addon' }, 500);
		}
	}
};
