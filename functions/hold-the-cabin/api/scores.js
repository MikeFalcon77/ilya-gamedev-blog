// Leaderboard API, a Cloudflare Pages Function served at /hold-the-cabin/api/scores.
// Deployed verbatim without a build step: keep it one dependency-free ES module.
//
// The list lives in one KV key. KV has no transactions and is eventually consistent:
// a write can take 60 s or more to be seen in other locations. So of two scores posted
// from different locations within about a minute the later write can drop the other one,
// and can bring back a row that was just deleted by hand. That is accepted for a small
// game; the rate limit and the single use of tokens are best-effort for the same reason.

const LIST_KEY = 'top';
/** Also in src/leaderboard.ts. */
const MAX_STORED = 100;
const MAX_BODY_BYTES = 1024;
const MAX_NAME = 12;
const MAX_SCORE = 100000;
const RATE_WINDOW_MS = 10_000;
const RATE_TTL_S = 60; // the KV minimum
const IP_SALT = 'hold-the-cabin/v1';
const SECRET_KEY = 'secret';
const TOKEN_MAX_AGE_S = 30 * 60;
/** The token request reaches the server a little after the game has started. */
const SLACK_S = 5;
/** The same for a landing, where the client may have asked twice: 4 s of timeout, 2 s of pause, 4 s, and a margin. */
const LATE_START_S = 11;
/** KV takes one write per second to a key. */
const WRITE_RETRY_MS = 1100;
const FALLBACK_NAME = 'Player';
/** Whole words, so that names that merely contain one pass. Lower case, with е for ё. */
const BLOCKLIST = new Set(
  (
    'fuck fucks fucked fucker fuckers fucking fuckyou motherfucker shit shits shitty bullshit cunt cunts ' +
    'bitch bitches nigger niggers nigga niggas ' +
    'хуй хуя хую хуем хуев хуевый хуйня хуйло нахуй похуй пизда пизды пизде пизду пиздой пиздец пиздеть пиздюк ' +
    'блядь бляди блядский блять ебаный ебаная ебаные ебанутый ебать ебал заебал заебать уебан уебок ' +
    'пидор пидоры пидора пидорас пидарас мудак мудаки мудака'
  ).split(' '),
);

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
  const words = name.toLowerCase().replaceAll('ё', 'е').split(/[^\p{L}]+/u);
  return words.some((word) => BLOCKLIST.has(word)) ? FALLBACK_NAME : name;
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

/**
 * Adds an entry to a sorted list, after any equal scores. A full list drops its last entry,
 * which is the new one (rank null) unless it beats another. Does not mutate.
 */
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

/**
 * The stored table, or null if it is not a list. `intact` is false when some entries are malformed and left out:
 * writing the list back would lose them. A missing key is an empty table; a failing KV read throws.
 */
async function readList(kv) {
  const text = await kv.get(LIST_KEY);
  if (text === null) return { list: [], intact: true };
  let stored;
  try {
    stored = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(stored)) return null;
  const valid = stored.filter(isEntry);
  return {
    list: valid.sort((a, b) => b.score - a.score).slice(0, MAX_STORED),
    intact: valid.length === stored.length,
  };
}

async function writeList(kv, list) {
  const text = JSON.stringify(list);
  try {
    await kv.put(LIST_KEY, text);
  } catch (error) {
    console.error(error);
    await new Promise((resolve) => setTimeout(resolve, WRITE_RETRY_MS));
    await kv.put(LIST_KEY, text);
  }
}

/** The table is there but damaged, most likely by an edit by hand. It must not be overwritten. */
const corrupted = () => respond(500, { error: 'table_corrupted' });

async function readBody(request) {
  if (Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) return null;
  try {
    const bytes = await request.arrayBuffer();
    return bytes.byteLength > MAX_BODY_BYTES ? null : JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/** An IPv4 address as it is; of an IPv6 address the /64 prefix, since one client has all of it. */
function clientNetwork(ip) {
  if (!ip.includes(':') || ip.includes('.')) return ip;
  const [head, tail] = ip.split('::').map((part) => (part === '' ? [] : part.split(':')));
  const groups = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head;
  return groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':');
}

async function rateKey(request) {
  const ip = clientNetwork(request.headers.get('CF-Connecting-IP') ?? 'unknown');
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
  const table = await readList(kv);
  return table ? respond(200, { top: table.list }) : corrupted();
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
  if (valid.result === 'earth' && elapsed < RULES.sessionSeconds - LATE_START_S) {
    return respond(400, { error: 'too_early' });
  }
  if (valid.score > scoreCap(elapsed + SLACK_S)) return respond(400, { error: 'score_too_high' });

  const usedKey = `used:${token.nonce}`;
  if ((await kv.get(usedKey)) !== null) return respond(409, { error: 'token_used' });
  const key = await rateKey(request);
  const last = await kv.get(key);
  if (last !== null && now - Number(last) < RATE_WINDOW_MS) return respond(429, { error: 'slow_down' });

  const table = await readList(kv);
  if (!table?.intact) return corrupted();
  const { list, rank } = insert(table.list, { ...valid, date: new Date(now).toISOString().slice(0, 10) });
  // The table first: if this fails, the client can try again with the same token.
  if (rank !== null) await writeList(kv, list);
  // The score is stored now. An error here must not make the client post it again.
  const marks = await Promise.allSettled([
    kv.put(usedKey, '1', { expirationTtl: TOKEN_MAX_AGE_S }),
    kv.put(key, String(now), { expirationTtl: RATE_TTL_S }),
  ]);
  for (const mark of marks) if (mark.status === 'rejected') console.error(mark.reason);
  return respond(200, { top: list, rank });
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
