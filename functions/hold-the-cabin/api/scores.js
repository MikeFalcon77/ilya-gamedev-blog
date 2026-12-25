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
const SECRET_KEY = 'secret';
const TOKEN_MAX_AGE_S = 30 * 60;
/** The token request reaches the server a little after the game has started. Keep above the client's timeout. */
const SLACK_S = 5;
const FALLBACK_NAME = 'Player';
const BLOCKLIST = ['fuck', 'shit', 'cunt', 'bitch', 'nigg', 'хуй', 'хуё', 'пизд', 'бляд', 'ебан', 'ебат', 'пидор', 'мудак'];

/** The rules of src/game.ts that limit a score. cap.test.ts checks that they still match. */
export const RULES = {
  sessionSeconds: 75,
  firstFaultDelay: 1,
  /** Seconds between faults, at the start and at the end of a session. */
  spawnInterval: [2.6, 0.9],
  /** Seconds before a fault times out, likewise. */
  faultSeconds: [5, 2.5],
  meteorTimes: [30, 55],
  meteorFaults: 3,
  meteorTimeFactor: 1.4,
  orderStarts: [20, 40, 60],
  orderSeconds: 5,
  orderFactor: 2,
  comboPoints: 100,
  maxCombo: 5,
  timeBonus: 50,
};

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
  return `rl:${toHex(new Uint8Array(digest)).slice(0, 16)}`;
}

/**
 * More than any play can score in the first `seconds` of a game. Every fault that can have appeared by then
 * is repaired at once, for the full time bonus, and at the double price if it can live until an order.
 */
export function scoreCap(seconds) {
  const r = RULES;
  const until = Math.min(Math.max(seconds, 0), r.sessionSeconds);
  const at = ([from, to], time) => from + ((to - from) * time) / r.sessionSeconds;
  const factor = (time, life) =>
    r.orderStarts.some((start) => time < start + r.orderSeconds && time + life >= start) ? r.orderFactor : 1;

  let sum = 0;
  let combo = 0;
  for (let time = r.firstFaultDelay; time <= until; time += at(r.spawnInterval, time)) {
    combo = Math.min(combo + 1, r.maxCombo);
    sum += (r.comboPoints * combo + r.timeBonus) * factor(time, at(r.faultSeconds, time));
  }
  const best = r.comboPoints * r.maxCombo + r.timeBonus;
  for (const time of r.meteorTimes) {
    if (time <= until) sum += r.meteorFaults * best * factor(time, at(r.faultSeconds, time) * r.meteorTimeFactor);
  }
  // A meteor shifts the later faults in time, which can bring one more of them into each order after it:
  // that is the constant. The 10% is a margin.
  return Math.ceil(sum * 1.1 + r.meteorTimes.length * best);
}

const toHex = (bytes) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
const randomHex = (length) => toHex(crypto.getRandomValues(new Uint8Array(length)));

function importKey(secret) {
  const algorithm = { name: 'HMAC', hash: 'SHA-256' };
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), algorithm, false, ['sign', 'verify']);
}

/** Starts a game: a signed `<issue time>.<nonce>.<signature>`. */
async function postStart(env, kv) {
  const issued = Date.now();
  let secret = env.HTC_SECRET || (await kv.get(SECRET_KEY));
  if (!secret) {
    secret = randomHex(32);
    await kv.put(SECRET_KEY, secret);
  }
  const payload = `${issued}.${randomHex(16)}`;
  const signature = await crypto.subtle.sign('HMAC', await importKey(secret), new TextEncoder().encode(payload));
  return respond(200, { token: `${payload}.${toHex(new Uint8Array(signature))}` });
}

/** The { issued, nonce } of a token signed by this server, or null. */
async function readToken(token, env, kv) {
  const match = typeof token === 'string' && /^((\d{13})\.([0-9a-f]{32}))\.([0-9a-f]{64})$/.exec(token);
  if (!match) return null;
  const [, payload, issued, nonce, signature] = match;
  const secret = env.HTC_SECRET || (await kv.get(SECRET_KEY));
  if (!secret) return null;
  const key = await importKey(secret);
  const valid = await crypto.subtle.verify('HMAC', key, fromHex(signature), new TextEncoder().encode(payload));
  return valid ? { issued: Number(issued), nonce } : null;
}

async function getScores(kv) {
  return respond(200, { top: (await readList(kv)).slice(0, TOP_SIZE) });
}

async function post(request, env, kv) {
  const now = Date.now();
  const body = await readBody(request);
  if (body?.start === true) return postStart(env, kv);
  const valid = validate(body);
  if (!valid) return respond(400, { error: 'bad_request' });

  if (body.token === undefined || body.token === null) return respond(400, { error: 'token_required' });
  const token = await readToken(body.token, env, kv);
  if (!token) return respond(400, { error: 'bad_token' });
  const elapsed = (now - token.issued) / 1000;
  if (elapsed > TOKEN_MAX_AGE_S) return respond(400, { error: 'token_expired' });
  if (valid.result === 'earth' && elapsed < RULES.sessionSeconds - SLACK_S) {
    return respond(400, { error: 'too_early' });
  }
  if (valid.score > scoreCap(elapsed + SLACK_S)) return respond(400, { error: 'score_too_high' });

  const usedKey = `used:${token.nonce}`;
  if ((await kv.get(usedKey)) !== null) return respond(409, { error: 'token_used' });
  const key = await rateKey(request);
  const last = await kv.get(key);
  if (last !== null && now - Number(last) < RATE_WINDOW_MS) return respond(429, { error: 'slow_down' });

  const current = await readList(kv);
  await kv.put(key, String(now), { expirationTtl: RATE_TTL_S });
  await kv.put(usedKey, '1', { expirationTtl: TOKEN_MAX_AGE_S });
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
    return method === 'GET' ? await getScores(kv) : await post(request, env, kv);
  } catch (error) {
    console.error(error);
    return respond(500, { error: 'server_error' });
  }
}

export const onRequestGet = onRequest;
export const onRequestPost = onRequest;
export const onRequestOptions = onRequest;
