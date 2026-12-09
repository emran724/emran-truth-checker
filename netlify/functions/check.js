/**
 * Netlify Serverless Function: Truth Social Account Verifier
 * Features:
 * - Full Chrome 131 desktop headers (Referer, Origin, Accept-Language, Sec-Fetch) to pass Cloudflare WAF
 * - Tier 0: Direct 0-credit fast check (1.4s) -> Tier 1: ScraperAPI Desktop Header check (2.6s) -> Tier 2: JS Render Bypass
 * - Strictly stays under 9.0s total so Netlify Free Tier (10s limit) never throws 502 timeouts
 * - Accurate HTML & JSON parser that never confuses Cloudflare challenge pages with Suspended profiles
 * - Full HTTP/HTTPS CONNECT proxy tunnel support when Custom Proxy mode is active in Admin Panel
 */

const http = require('http');
const https = require('https');
const tls = require('tls');
const zlib = require('zlib');

const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

const DEFAULT_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * Build realistic Chrome headers required by Truth Social's Cloudflare rules
 */
function buildTruthSocialHeaders(customUserAgent, customCookies, isApi = true) {
  const headers = {
    'User-Agent': customUserAgent || DEFAULT_BROWSER_UA,
    Accept: isApi
      ? 'application/json, text/plain, */*'
      : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: 'https://truthsocial.com/',
    Origin: 'https://truthsocial.com',
    'Sec-Ch-Ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': isApi ? 'empty' : 'document',
    'Sec-Fetch-Mode': isApi ? 'cors' : 'navigate',
    'Sec-Fetch-Site': 'same-origin',
  };

  if (customCookies) {
    headers.Cookie = customCookies;
  }

  return headers;
}

/**
 * Extract clean Truth Social username from full profile URL or @handle
 */
function extractUsername(input) {
  if (!input) return '';
  let str = String(input).trim();
  str = str.replace(/^https?:\/\/(www\.)?truthsocial\.com\//i, '');
  str = str.split('?')[0].split('#')[0].split('/')[0];
  str = str.replace(/^@+/, '').trim();
  return str;
}

/**
 * Parse JSON even if headless browser (render=true) wrapped it inside <pre>...</pre>
 */
function parseApiJson(rawText) {
  if (!rawText) return null;
  const trimmed = rawText.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const preMatch = trimmed.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
    if (preMatch && preMatch[1]) {
      const unescaped = preMatch[1]
        .replace(/&quot;/g, '"')
        .replace(/&#34;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .trim();
      try {
        return JSON.parse(unescaped);
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Extract readable error message if ScraperAPI itself returns a 403/429 JSON notice
 */
function extractScraperApiError(rawText) {
  if (!rawText) return null;
  const trimmed = rawText.trim();
  if (trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<html')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    const msg = parsed.message || parsed.error || parsed.detail;
    return typeof msg === 'string' ? msg.slice(0, 110) : null;
  } catch {
    if (trimmed.length > 0 && trimmed.length < 140 && !trimmed.includes('<')) {
      return trimmed;
    }
    return null;
  }
}

/**
 * Tier 0: Direct fast request with full Chrome browser headers (0 credits)
 */
async function directBrowserAttempt(targetUrl, timeoutMs, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(targetUrl, {
      method: 'GET',
      headers: buildTruthSocialHeaders(options.userAgent, options.cookies, true),
      signal: controller.signal,
    });
    const text = await res.text();
    return {
      status: res.status,
      text,
      usedRender: false,
      source: 'Direct Fast',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * ScraperAPI request attempt with full browser headers & strict AbortController timeout
 */
async function singleScraperAttempt(apiKey, targetUrl, timeoutMs, options = {}) {
  const params = new URLSearchParams({
    api_key: apiKey,
    url: targetUrl,
    country_code: 'us',
    device_type: 'desktop',
  });

  if (options.render) {
    params.set('render', 'true');
  } else {
    params.set('keep_headers', 'true');
  }

  const forwardHeaders = options.render
    ? {}
    : buildTruthSocialHeaders(options.userAgent, options.cookies, options.isApi !== false);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`https://api.scraperapi.com/?${params.toString()}`, {
      method: 'GET',
      headers: forwardHeaders,
      signal: controller.signal,
    });
    const text = await res.text();
    return {
      status: res.status,
      text,
      usedRender: Boolean(options.render),
      source: options.render ? 'CF Bypass' : 'Proxy API',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Direct HTTPS request tunneled through a Custom HTTP/HTTPS Proxy (zero dependencies)
 */
function fetchViaCustomHttpProxy(targetUrl, proxyUrl, customHeaders, timeoutMs) {
  return new Promise((resolve, reject) => {
    let target;
    let proxy;
    try {
      target = new URL(targetUrl);
      proxy = new URL(proxyUrl);
    } catch {
      return reject(new Error('Invalid proxy URL format in Admin Panel'));
    }

    if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
      return reject(new Error('Custom proxy tunnel supports http:// or https:// proxies'));
    }

    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
    const targetPort = Number(target.port) || 443;
    const connectHeaders = {
      Host: `${target.hostname}:${targetPort}`,
    };

    if (proxy.username || proxy.password) {
      const auth = Buffer.from(
        `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
      ).toString('base64');
      connectHeaders['Proxy-Authorization'] = `Basic ${auth}`;
    }

    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => {
      try {
        connectReq.destroy();
      } catch {}
      done(new Error('Custom proxy timeout'));
    }, timeoutMs);

    const connectReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: connectHeaders,
    });

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return done(new Error(`Proxy CONNECT rejected (${res.statusCode})`));
      }

      const tlsSocket = tls.connect({
        socket,
        servername: target.hostname,
      });

      const browserHeaders = buildTruthSocialHeaders(
        customHeaders['User-Agent'],
        customHeaders['Cookie'],
        true
      );

      const req = https.request(
        {
          hostname: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: 'GET',
          createConnection: () => tlsSocket,
          headers: {
            Host: target.hostname,
            'Accept-Encoding': 'gzip, deflate',
            ...browserHeaders,
          },
        },
        (upstreamRes) => {
          const chunks = [];
          upstreamRes.on('data', (chunk) => chunks.push(chunk));
          upstreamRes.on('end', () => {
            const buf = Buffer.concat(chunks);
            const enc = (upstreamRes.headers['content-encoding'] || '').toLowerCase();
            const finishDecode = (decodedBuf) => {
              done(null, {
                status: upstreamRes.statusCode || 500,
                text: decodedBuf.toString('utf8'),
                usedRender: false,
                mode: 'custom_proxy',
                source: 'Custom Proxy',
              });
            };
            if (enc === 'gzip') {
              zlib.gunzip(buf, (e, out) => finishDecode(e ? buf : out));
            } else if (enc === 'deflate') {
              zlib.inflate(buf, (e, out) => finishDecode(e ? buf : out));
            } else {
              finishDecode(buf);
            }
          });
        }
      );

      req.on('error', (err) => done(err));
      req.end();
    });

    connectReq.on('error', (err) => done(err));
    connectReq.end();
  });
}

/**
 * Multi-tier Cloudflare-aware verifier (Strictly < 9.0s total for Netlify)
 */
async function verifyTruthSocialAccount(apiKey, username, options = {}) {
  const apiUrl = `https://truthsocial.com/api/v1/accounts/lookup?acct=${encodeURIComponent(username)}`;
  const profileUrl = `https://truthsocial.com/@${encodeURIComponent(username)}`;
  const mode = options.engineMode || 'auto';
  const allowRetry = options.autoRetry !== false;

  // Custom Proxy Mode (from Admin Panel)
  if (mode === 'custom_proxy') {
    if (!options.proxy) {
      throw new Error('Custom Proxy mode active, but no proxy set in Admin Panel');
    }
    return await fetchViaCustomHttpProxy(
      apiUrl,
      options.proxy,
      { Cookie: options.cookies, 'User-Agent': options.userAgent },
      8000
    );
  }

  let lastResult = null;
  let lastError = null;

  // Tier 0: Direct browser-header lookup (0 credits, 1.4s max)
  if (mode === 'auto' || mode === 'economy') {
    try {
      const directRes = await directBrowserAttempt(apiUrl, 1400, options);
      const isJson = directRes.text && directRes.text.trim().startsWith('{');
      if ((directRes.status === 200 && isJson) || directRes.status === 404 || directRes.status === 410) {
        return { ...directRes, mode: 'api' };
      }
    } catch {
      // Fall through to ScraperAPI immediately
    }
  }

  // Tier 1: ScraperAPI Desktop Lookup with full browser headers (1 credit, 2.6s max)
  if (mode !== 'cf_bypass') {
    try {
      const res1 = await singleScraperAttempt(apiKey, apiUrl, 2600, {
        ...options,
        render: false,
        isApi: true,
      });
      const isJsonBody = res1.text && res1.text.trim().startsWith('{');
      if (
        (res1.status === 200 && isJsonBody) ||
        res1.status === 404 ||
        res1.status === 410 ||
        res1.status === 401 ||
        res1.status === 429
      ) {
        return { ...res1, mode: 'api' };
      }
      lastResult = { ...res1, mode: 'api' };
    } catch (err) {
      lastError = err;
      if (!allowRetry) throw err;
    }
  }

  if (!allowRetry && mode !== 'cf_bypass') {
    if (lastResult) return lastResult;
    throw lastError || new Error('Request failed');
  }

  // Tier 2: Chrome JS Render Cloudflare Bypass (4.8s in auto mode, 8.6s in cf_bypass mode)
  const renderTimeout = mode === 'cf_bypass' ? 8600 : 4800;
  try {
    const res2 = await singleScraperAttempt(apiKey, profileUrl, renderTimeout, {
      ...options,
      render: true,
      isApi: false,
    });

    if (
      res2.status === 200 ||
      res2.status === 404 ||
      res2.status === 410 ||
      res2.status === 401 ||
      res2.status === 429
    ) {
      return { ...res2, mode: 'html' };
    }
    lastResult = { ...res2, mode: 'html' };
  } catch (err) {
    lastError = err;
  }

  if (lastResult) return lastResult;
  throw lastError || new Error('Cloudflare bypass timed out — switch to 1x speed');
}

/**
 * Parse SSR/Rendered HTML response from https://truthsocial.com/@username
 */
function parseProfileHtml(html, username, latencyMs) {
  const lower = (html || '').toLowerCase();

  // Detect Cloudflare challenge / block pages accurately (never mark as suspended)
  if (
    lower.includes('just a moment...') ||
    lower.includes('attention required! | cloudflare') ||
    lower.includes('cf-browser-verification') ||
    lower.includes('challenges.cloudflare.com') ||
    lower.includes('cf-error-details') ||
    lower.includes('enable javascript and cookies to continue')
  ) {
    const msg = 'Blocked by Cloudflare (403) — Try 1x Speed or CF Bypass Mode';
    return { username, status: 'error', httpStatus: 403, latencyMs, reason: msg, detail: msg, details: msg };
  }

  // Detect explicit suspension or not-found notices
  if (
    lower.includes('account suspended') ||
    lower.includes('has been suspended') ||
    lower.includes('page not found') ||
    lower.includes('user not found') ||
    lower.includes("doesn't exist") ||
    lower.includes('does not exist')
  ) {
    const msg = 'Account Suspended / Not Found';
    return { username, status: 'suspended', httpStatus: 200, latencyMs, detail: msg, details: msg };
  }

  // Check og:title or <title> for @username
  const ogMatch =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);

  const ogTitle = ogMatch && ogMatch[1] ? ogMatch[1].trim() : '';
  const pageTitle = titleMatch && titleMatch[1] ? titleMatch[1].trim() : '';
  const handleNeedle = `@${username.toLowerCase()}`;

  if (
    ogTitle.toLowerCase().includes(handleNeedle) ||
    pageTitle.toLowerCase().includes(handleNeedle) ||
    lower.includes(`"acct":"${username.toLowerCase()}"`)
  ) {
    const label = ogTitle || `@${username}`;
    const msg = `Live — ${label} (CF Bypassed)`;
    return { username, status: 'live', httpStatus: 200, latencyMs, detail: msg, details: msg };
  }

  const msg = 'Unrendered Page Shell (Click Retry)';
  return { username, status: 'error', httpStatus: 200, latencyMs, reason: msg, detail: msg, details: msg };
}

function jsonResponse(payload) {
  return {
    statusCode: 200,
    headers: CORS_HEADERS,
    body: JSON.stringify(payload),
  };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }

  const start = Date.now();
  let username = '';

  try {
    const body = event.body ? JSON.parse(event.body) : {};
    const qs = event.queryStringParameters || {};
    const rawTarget =
      body.username ||
      body.url ||
      body.profileUrl ||
      body.link ||
      qs.username ||
      qs.url ||
      '';

    username = extractUsername(rawTarget);

    if (!username) {
      const msg = 'Invalid username or profile link';
      return jsonResponse({
        username: '',
        status: 'error',
        httpStatus: 0,
        latencyMs: Date.now() - start,
        reason: msg,
        detail: msg,
        details: msg,
      });
    }

    const apiKey = (body.apiKey || process.env.SCRAPER_API_KEY || '').trim();
    if (!apiKey && body.engineMode !== 'custom_proxy') {
      const msg = 'Missing SCRAPER_API_KEY in Netlify';
      return jsonResponse({
        username,
        status: 'error',
        httpStatus: 0,
        latencyMs: Date.now() - start,
        reason: msg,
        detail: msg,
        details: msg,
      });
    }

    const result = await verifyTruthSocialAccount(apiKey, username, {
      proxy: body.proxy,
      cookies: body.cookies,
      userAgent: body.userAgent,
      autoRetry: body.autoRetry,
      engineMode: body.engineMode,
    });

    const latencyMs = Date.now() - start;
    const code = result.status;

    // 200 OK
    if (code === 200) {
      if (result.mode === 'html') {
        return jsonResponse(parseProfileHtml(result.text, username, latencyMs));
      }

      const data = parseApiJson(result.text);
      if (data && typeof data === 'object') {
        if (data.suspended === true || data.deactivated === true) {
          const msg = 'Account Suspended (API)';
          return jsonResponse({
            username: data.username || username,
            status: 'suspended',
            httpStatus: code,
            latencyMs,
            detail: msg,
            details: msg,
          });
        }

        if (data.id || data.username) {
          const followers = typeof data.followers_count === 'number' ? data.followers_count : 0;
          const tag = result.source || 'Verified';
          const msg = `Live — @${data.username || username} (${followers.toLocaleString()} followers • ${tag})`;
          return jsonResponse({
            username: data.username || username,
            status: 'live',
            httpStatus: code,
            latencyMs,
            detail: msg,
            details: msg,
          });
        }

        if (typeof data.error === 'string' && data.error.toLowerCase().includes('not found')) {
          const msg = 'Suspended / Not Found (API)';
          return jsonResponse({
            username,
            status: 'suspended',
            httpStatus: code,
            latencyMs,
            detail: msg,
            details: msg,
          });
        }
      }

      if (result.text && result.text.includes('<html')) {
        return jsonResponse(parseProfileHtml(result.text, username, latencyMs));
      }

      const msg = 'Cloudflare Challenge (Click Retry)';
      return jsonResponse({
        username,
        status: 'error',
        httpStatus: code,
        latencyMs,
        reason: msg,
        detail: msg,
        details: msg,
      });
    }

    // 404 / 410: Suspended or deleted
    if (code === 404 || code === 410) {
      const msg = code === 410 ? 'Suspended / Gone (410)' : 'Suspended / Not Found (404)';
      return jsonResponse({
        username,
        status: 'suspended',
        httpStatus: code,
        latencyMs,
        detail: msg,
        details: msg,
      });
    }

    // 401: Invalid Key
    if (code === 401) {
      const msg = 'Invalid ScraperAPI Key (401)';
      return jsonResponse({
        username,
        status: 'error',
        httpStatus: code,
        latencyMs,
        reason: msg,
        detail: msg,
        details: msg,
      });
    }

    // 403: Cloudflare WAF or ScraperAPI Account Notice
    if (code === 403) {
      const scraperMsg = extractScraperApiError(result.text);
      const msg = scraperMsg
        ? `ScraperAPI Notice: ${scraperMsg}`
        : 'Blocked by Cloudflare (403) — Try CF Bypass Mode in Admin';
      return jsonResponse({
        username,
        status: 'error',
        httpStatus: code,
        latencyMs,
        reason: msg,
        detail: msg,
        details: msg,
      });
    }

    // 429: Rate limit / Concurrency limit
    if (code === 429) {
      const msg = 'Rate Limit / Max 5 Threads Reached (429) — Use 1x Speed';
      return jsonResponse({
        username,
        status: 'error',
        httpStatus: code,
        latencyMs,
        reason: msg,
        detail: msg,
        details: msg,
      });
    }

    const msg = `Upstream HTTP ${code}`;
    return jsonResponse({
      username,
      status: 'error',
      httpStatus: code,
      latencyMs,
      reason: msg,
      detail: msg,
      details: msg,
    });
  } catch (err) {
    const msg = err.name === 'AbortError' ? 'API timeout (retry at 1x speed)' : err.message || 'API request error';
    return jsonResponse({
      username,
      status: 'error',
      httpStatus: 0,
      latencyMs: Date.now() - start,
      reason: msg,
      detail: msg,
      details: msg,
    });
  }
};
