/**
 * Netlify Serverless Function: Truth Social Account Verifier
 * Features:
 * - Multi-stage Cloudflare bypass: Fast 1-credit check -> Chrome JS Render (render=true) + Residential IP (premium=true)
 * - Automatic fallback to render=true alone if ScraperAPI plan restricts premium proxies
 * - Extracts JSON cleanly even when headless Chrome wraps API output in <pre> tags
 * - Built-in HTTP/HTTPS Proxy CONNECT tunnel when Custom Proxy is set in Admin Panel
 * - Zero external dependencies (Node 18+ built-ins)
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
    // Extract content inside <pre> tag if rendered by headless Chrome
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
      try { connectReq.destroy(); } catch {}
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

      const req = https.request(
        {
          hostname: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: 'GET',
          createConnection: () => tlsSocket,
          headers: {
            Host: target.hostname,
            'User-Agent':
              customHeaders['User-Agent'] ||
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Accept: 'application/json, text/html;q=0.9,*/*;q=0.8',
            'Accept-Encoding': 'gzip, deflate',
            ...(customHeaders['Cookie'] ? { Cookie: customHeaders['Cookie'] } : {}),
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
                usedPremium: false,
                mode: 'custom_proxy',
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
 * Perform a single request through ScraperAPI with strict AbortController timeout
 */
async function singleScraperAttempt(apiKey, targetUrl, timeoutMs, options = {}) {
  const endpoint = new URL('https://api.scraperapi.com/');
  endpoint.searchParams.set('api_key', apiKey);
  endpoint.searchParams.set('url', targetUrl);
  endpoint.searchParams.set('country_code', 'us');
  endpoint.searchParams.set('device_type', 'desktop');

  if (options.premium) {
    endpoint.searchParams.set('premium', 'true');
  }
  if (options.render) {
    endpoint.searchParams.set('render', 'true');
  }

  const customHeaders = {};
  if (options.cookies || options.userAgent) {
    endpoint.searchParams.set('keep_headers', 'true');
    if (options.cookies) customHeaders['Cookie'] = String(options.cookies).trim();
    if (options.userAgent) customHeaders['User-Agent'] = String(options.userAgent).trim();
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(endpoint.toString(), {
      method: 'GET',
      headers: customHeaders,
      signal: controller.signal,
    });
    const text = await res.text();
    return {
      status: res.status,
      text,
      usedPremium: Boolean(options.premium),
      usedRender: Boolean(options.render),
      saStatus: res.headers.get('sa-status-code') || '',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check if a 403 response came from ScraperAPI plan/credit rules
 */
function extractScraperApiError(bodyText) {
  if (!bodyText) return null;
  const lower = bodyText.toLowerCase();
  if (
    lower.includes('current plan') ||
    lower.includes('upgrade your plan') ||
    lower.includes('not available on your plan') ||
    lower.includes('api key') ||
    lower.includes('request limit') ||
    lower.includes('credits')
  ) {
    return bodyText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
  }
  return null;
}

/**
 * Smart multi-stage fetch with Cloudflare JS + Residential Bypass
 */
async function fetchWithCloudflareBypass(apiKey, username, options = {}) {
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
      8500
    );
  }

  let lastResult = null;
  let lastError = null;

  // Stage 1: Fast 1-credit standard check (skipped if cf_bypass mode is forced)
  if (mode !== 'cf_bypass') {
    try {
      const res1 = await singleScraperAttempt(apiKey, apiUrl, 3400, {
        ...options,
        premium: false,
        render: false,
      });
      if (res1.status === 200 || res1.status === 404 || res1.status === 410 || res1.status === 401 || res1.status === 429) {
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
    throw lastError;
  }

  // Stage 2: Cloudflare Bypass via Chrome JS Render + Residential IP
  const usePremium = mode !== 'economy';
  try {
    const res2 = await singleScraperAttempt(apiKey, apiUrl, 8500, {
      ...options,
      premium: usePremium,
      render: true,
    });

    // If ScraperAPI plan restricts premium=true, immediately retry with render=true alone
    if (res2.status === 403 && usePremium && extractScraperApiError(res2.text)) {
      const res2Free = await singleScraperAttempt(apiKey, profileUrl, 8500, {
        ...options,
        premium: false,
        render: true,
      });
      return { ...res2Free, mode: 'html' };
    }

    if (res2.status === 200 || res2.status === 404 || res2.status === 410 || res2.status === 401 || res2.status === 429) {
      return { ...res2, mode: 'api' };
    }
    lastResult = { ...res2, mode: 'api' };
  } catch (err) {
    lastError = err;
  }

  if (lastResult) return lastResult;
  throw lastError || new Error('Request timed out during Cloudflare bypass');
}

/**
 * Parse SSR HTML response from https://truthsocial.com/@username
 */
function parseProfileHtml(html, username, latencyMs) {
  const lower = (html || '').toLowerCase();

  if (
    lower.includes('just a moment...') ||
    lower.includes('cf-browser-verification') ||
    lower.includes('challenges.cloudflare.com')
  ) {
    const msg = 'Cloudflare Challenge (Retry)';
    return { username, status: 'error', httpStatus: 200, latencyMs, reason: msg, detail: msg, details: msg };
  }

  if (lower.includes('account suspended') || lower.includes('has been suspended')) {
    const msg = 'Account Suspended (Profile)';
    return { username, status: 'suspended', httpStatus: 200, latencyMs, detail: msg, details: msg };
  }

  const ogMatch =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);

  if (ogMatch && ogMatch[1]) {
    const ogTitle = ogMatch[1].trim();
    if (ogTitle.toLowerCase().includes(`@${username.toLowerCase()}`)) {
      const msg = `Live — ${ogTitle} (CF Bypassed)`;
      return { username, status: 'live', httpStatus: 200, latencyMs, detail: msg, details: msg };
    }
  }

  const msg = 'Suspended / Not Found';
  return { username, status: 'suspended', httpStatus: 200, latencyMs, detail: msg, details: msg };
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
      body.username || body.url || body.profileUrl || body.link ||
      qs.username || qs.url || '';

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

    const result = await fetchWithCloudflareBypass(apiKey, username, {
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
          const tag = result.usedRender ? 'CF Bypassed' : result.mode === 'custom_proxy' ? 'Custom Proxy' : 'Fast IP';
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

      // If rendered page returned HTML profile instead of JSON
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

    // 403: Cloudflare WAF or ScraperAPI Plan Notice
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

    // 429: Rate limit / Credits exhausted
    if (code === 429) {
      const msg = 'ScraperAPI Rate Limit / Credits Exhausted (429)';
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
    const msg = err.name === 'AbortError' ? 'API timeout (retry)' : (err.message || 'API request error');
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
