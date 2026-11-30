import { createHash } from 'crypto';
import { waitUntil } from '@vercel/functions';
import { supabaseConfig } from '../config/index.js';

const ACTORS = new Set([
  'human',
  'googlebot',
  'bingbot',
  'seo_bot',
  'ai_bot',
  'other_bot',
  'unknown',
]);

export function classifyActor(userAgent) {
  const ua = String(userAgent || '').toLowerCase();
  if (!ua) return 'unknown';
  if (ua.includes('googlebot') || ua.includes('google-inspectiontool') || ua.includes('storebot-google')) {
    return 'googlebot';
  }
  if (ua.includes('bingbot') || ua.includes('adidxbot')) return 'bingbot';
  if (/gptbot|claudebot|claude-web|ccbot|bytespider|perplexitybot|google-extended|amazonbot|meta-externalagent|chatgpt-user/.test(ua)) {
    return 'ai_bot';
  }
  if (/ahrefs|semrush|mj12bot|dotbot|petalbot|blexbot|serpstat|screaming frog|dataforseo|barkrowler/.test(ua)) {
    return 'seo_bot';
  }
  if (/bot|crawler|spider|slurp|crawl/.test(ua)) return 'other_bot';
  return 'human';
}

export function clientIp(req) {
  const forwarded = req.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded[0]) {
    return String(forwarded[0]).split(',')[0].trim();
  }
  const realIp = req.headers?.['x-real-ip'];
  return typeof realIp === 'string' && realIp.trim() ? realIp.trim() : null;
}

export function hashClient(ip) {
  if (!ip) return null;
  const salt = process.env.ORIGIN_LOG_SALT || 'decodorul-origin-log';
  return createHash('sha256').update(`${salt}:${ip}`).digest('hex').slice(0, 16);
}

export function operationNameFromBody(body) {
  if (!body || typeof body !== 'object') return null;
  if (typeof body.operationName === 'string' && body.operationName.trim()) {
    return body.operationName.trim().slice(0, 64);
  }
  if (typeof body.query === 'string') {
    const match = /\b(?:query|mutation|subscription)\s+(\w+)/.exec(body.query);
    if (match?.[1]) return match[1].slice(0, 64);
  }
  return null;
}

function byteLengthOfChunk(chunk) {
  if (chunk == null || typeof chunk === 'function') return 0;
  if (Buffer.isBuffer(chunk)) return chunk.length;
  if (typeof chunk === 'string') return Buffer.byteLength(chunk);
  if (chunk instanceof Uint8Array) return chunk.byteLength;
  return 0;
}

async function writeOriginLog(input) {
  const url = supabaseConfig.url;
  const key = supabaseConfig.serviceRoleKey;
  if (!url || !key) return;

  const actor = ACTORS.has(input.actor) ? input.actor : 'unknown';
  const response = await fetch(`${url.replace(/\/$/, '')}/rest/v1/rpc/log_origin_request`, {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      p_source: 'api',
      p_route: input.route,
      p_method: input.method,
      p_status: input.status,
      p_bytes_in: input.bytesIn ?? 0,
      p_bytes_out: input.bytesOut ?? 0,
      p_duration_ms: input.durationMs ?? 0,
      p_op: input.op ?? null,
      p_actor: actor,
      p_client_hash: input.clientHash ?? null,
      p_detail: input.detail ?? null,
      p_rollup: Boolean(input.rollup),
    }),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`log_origin_request ${response.status} ${text.slice(0, 180)}`);
  }
}

function schedule(task) {
  const safe = Promise.resolve(task).catch((error) => {
    console.error('[origin-log]', error?.message || error);
  });
  // Register before the response finishes. A dynamic import here resolves
  // after the serverless invocation is frozen, so the insert never lands.
  waitUntil(safe);
}

export function logCompletedApiResponse({
  route,
  method,
  status,
  bytesIn,
  bytesOut,
  durationMs,
  op,
  actor,
  clientHash,
  rollup = false,
}) {
  console.info('[origin-log] schedule', route, status, bytesOut);
  schedule(writeOriginLog({
    route,
    method,
    status,
    bytesIn,
    bytesOut,
    durationMs,
    op,
    actor,
    clientHash,
    rollup,
  }));
}

export function attachOriginLogger({ route, rollup = false }) {
  return function originLogger(req, res, next) {
    const started = Date.now();
    let bytesOut = 0;
    let logged = false;
    const originalWrite = res.write;
    const originalEnd = res.end;

    res.write = function writeWithCount(...args) {
      bytesOut += byteLengthOfChunk(args[0]);
      return originalWrite.apply(this, args);
    };

    res.end = function endWithLog(...args) {
      if (!logged) {
        logged = true;
        bytesOut += byteLengthOfChunk(args[0]);
        const bytesIn = Buffer.isBuffer(req.rawBody)
          ? req.rawBody.length
          : Number(req.headers?.['content-length'] || 0) || 0;
        schedule(writeOriginLog({
          route,
          method: req.method || 'GET',
          status: res.statusCode || 200,
          bytesIn,
          bytesOut,
          durationMs: Date.now() - started,
          op: route === '/graphql' ? operationNameFromBody(req.body) : null,
          actor: classifyActor(req.headers?.['user-agent']),
          clientHash: hashClient(clientIp(req)),
          rollup,
        }));
      }
      return originalEnd.apply(this, args);
    };

    next();
  };
}
