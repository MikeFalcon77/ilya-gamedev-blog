// Leaderboard API, a Cloudflare Pages Function served at /hold-the-cabin/api/scores.
// Deployed verbatim without a build step: keep it one dependency-free ES module.
//
// The list lives in one KV key, and KV has no transactions: two posts at the
// same moment can overwrite each other and one score is lost. That is accepted
// for a small game, as is the rate limit being best-effort for the same reason.

const LIST_KEY = 'top';
const MAX_STORED = 50;
const TOP_SIZE = 10;
const MAX_BODY_BYTES = 1024;
const MAX_NAME = 12;
const MAX_SCORE = 100000;
const RATE_WINDOW_MS = 10_000;
const RATE_TTL_S = 60; // the KV minimum
const IP_SALT = 'hold-the-cabin/v1';
const FALLBACK_NAME = 'Player';
const BLOCKLIST = ['fuck', 'shit', 'cunt', 'bitch', 'nigg', 'хуй', 'хуё', 'пизд', 'бляд', 'ебан', 'ебат', 'пидор', 'мудак'];

function respond(status, body, headers = {}) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });
}

/** The name as it will be shown, or null if it is not acceptable. */
export function cleanName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .replace(/[^\p{Script=Latin}\p{Script=Cyrillic}0-9 _-]/gu, '')
    .replace(/ +/g, ' ')
    .trim();
  if (name === '' || [...name].length > MAX_NAME) return null;
  const letters = name.toLowerCase().replace(/[^\p{L}]/gu, '');
  return BLOCKLIST.some((word) => letters.includes(word)) ? FALLBACK_NAME : name;
}

function isScore(score) {
  return Number.isInteger(score) && score >= 1 && score <= MAX_SCORE;
}

function isResult(result) {
  return result === 'earth' || result === 'lost';
}

/** The cleaned { name, score, result } of a parsed request body, or null. */
export function validate(body) {
  if (typeof body !== 'object' || body === null) return null;
  const name = cleanName(body.name);
  if (name === null || !isScore(body.score) || !isResult(body.result)) return null;
  return { name, score: body.score, result: body.result };
}

/** Adds an entry to a sorted list, after any equal scores. Does not mutate. */
export function insert(list, entry) {
  const found = list.findIndex((other) => other.score < entry.score);
  const index = found === -1 ? list.length : found;
  return {
    list: [...list.slice(0, index), entry, ...list.slice(index)].slice(0, MAX_STORED),
    rank: index < MAX_STORED ? index + 1 : null,
  };
}

function isEntry(entry) {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    typeof entry.name === 'string' &&
    typeof entry.date === 'string' &&
    isScore(entry.score) &&
    isResult(entry.result)
  );
}

/** Malformed data counts as empty; a failing KV read throws, so that nothing is overwritten. */
async function readList(kv) {
  const text = await kv.get(LIST_KEY);
  try {
    const list = JSON.parse(text);
    return Array.isArray(list) ? list.filter(isEntry).sort((a, b) => b.score - a.score) : [];
  } catch {
    return [];
  }
}

async function readBody(request) {
  if (Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) return null;
  try {
    const bytes = await request.arrayBuffer();
    return bytes.byteLength > MAX_BODY_BYTES ? null : JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

async function rateKey(request) {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip + IP_SALT));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `rl:${hex.slice(0, 16)}`;
}

async function getScores(kv) {
  return respond(200, { top: (await readList(kv)).slice(0, TOP_SIZE) });
}

async function postScore(request, kv) {
  const valid = validate(await readBody(request));
  if (!valid) return respond(400, { error: 'bad_request' });

  const now = Date.now();
  const key = await rateKey(request);
  const last = await kv.get(key);
  if (last !== null && now - Number(last) < RATE_WINDOW_MS) return respond(429, { error: 'slow_down' });

  const current = await readList(kv);
  await kv.put(key, String(now), { expirationTtl: RATE_TTL_S });
  const { list, rank } = insert(current, { ...valid, date: new Date(now).toISOString().slice(0, 10) });
  if (rank !== null) await kv.put(LIST_KEY, JSON.stringify(list));
  return respond(200, { top: list.slice(0, TOP_SIZE), rank });
}

/** Pages calls this for the methods that have no handler of their own below. */
export async function onRequest({ request, env }) {
  const { method } = request;
  if (method === 'OPTIONS') return respond(204, null, { Allow: 'GET, POST, OPTIONS' });
  if (method !== 'GET' && method !== 'POST') {
    return respond(405, { error: 'method_not_allowed' }, { Allow: 'GET, POST, OPTIONS' });
  }
  const kv = env.HTC_SCORES;
  if (!kv) return respond(503, { error: 'storage_not_configured' });
  try {
    return method === 'GET' ? await getScores(kv) : await postScore(request, kv);
  } catch (error) {
    console.error(error);
    return respond(500, { error: 'server_error' });
  }
}

export const onRequestGet = onRequest;
export const onRequestPost = onRequest;
export const onRequestOptions = onRequest;
