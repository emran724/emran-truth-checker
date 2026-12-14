/**
 * Netlify Serverless Function: Truth Social Account Verifier
 * Features:
 * - Automatically reads Global Cloud Admin Settings (Netlify Blobs) so saving once works on all PCs & browsers
 * - Multi-provider support: ScraperAPI, WebScraping.AI (auto-detected UUID), Scrape.do, ScrapingBee & ZenRows
 * - Automatic key failover when a key's free trial credits run out, return 401/429, or hit 403 WAF
 * - Residential IP priority + Headless Chrome Render fallback within < 8.8s Netlify limit
 * - Built-in HTTP/HTTPS CONNECT proxy tunnel when Custom Proxy mode is selected in Admin Panel
 */

const http = require('http');
const https = require('https');
const tls = require('tls');
const zlib = require('zlib');
const { getStore, connectLambda } = require('@netlify/blobs');

const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

const DEFAULT_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * Load site-wide Admin Settings saved in Netlify Blobs (shared across all PCs & browsers)
 */
async function loadGlobalCloudConfig(event) {
  try {
    if (event && event.blobs) {
      connectLambda(event);
    }
    const store = getStore({ name: 'truth-verifier-global', consistency: 'strong' });
    const data = await store.get('admin-settings', { type: 'json' });
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

/**
 * Build realistic Chrome 131 headers for Truth Social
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
 * Parse JSON even if headless Chrome wraps output in <pre>...</pre>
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
 * Detect whether a 400/402/403/429 came from the scraper gateway (credits exhausted / plan restriction)
 * rather than Truth Social's Cloudflare firewall
 */
function detectScraperGatewayError(rawText, hasTargetStatusHeader) {
  if (!rawText) return null;
  const trimmed = rawText.trim();
  const lower = trimmed.toLowerCase();

  if (
    lower.includes('exhausted') ||
    lower.includes('out of credits') ||
    lower.includes('no credits') ||
    lower.includes('trial has expired') ||
    lower.includes('upgrade your plan') ||
    lower.includes('account has been suspended') ||
    lower.includes('invalid api key')
  ) {
    return {
      isCreditExhausted: true,
      message: 'API Credits Exhausted / Trial Expired — Auto-rotating next key',
    };
  }

  if (
    lower.includes('does not support') ||
    lower.includes('requires premium') ||
    lower.includes('requires ultra_premium') ||
    lower.includes('protected domain')
  ) {
    return {
      isPlanRestriction: true,
      message: trimmed.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120),
    };
  }

  if (!hasTargetStatusHeader && !lower.includes('cloudflare') && !lower.includes('just a moment')) {
    try {
      const parsed = JSON.parse(trimmed);
      const msg = parsed.message || parsed.error || parsed.detail;
      if (typeof msg === 'string' && msg.trim()) {
        return { isGatewayNotice: true, message: `API Gateway: ${msg.trim().slice(0, 120)}` };
      }
    } catch {
      if (!trimmed.startsWith('<') && trimmed.length > 0 && trimmed.length < 260) {
        return { isGatewayNotice: true, message: `API Gateway: ${trimmed.slice(0, 120)}` };
      }
    }
  }

  return null;
}

/**
 * Multi-Provider Scraper Request Attempt
 * Uses Residential Proxies by default to bypass Truth Social Cloudflare WAF cleanly
 */
async function singleScraperAttempt(rawKeyEntry, targetUrl, timeoutMs, options = {}) {
  const entry = String(rawKeyEntry || '').trim();
  let provider = 'scraperapi';
  let apiKey = entry;

  const prefixMatch = entry.match(/^(scraperapi|scrapedo|scrapingbee|zenrows|webscrapingai)\s*:\s*(.+)$/i);
  if (prefixMatch) {
    provider = prefixMatch[1].toLowerCase();
    apiKey = prefixMatch[2].trim();
  } else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entry)) {
    provider = 'webscrapingai';
  } else if (/^[0-9a-f]{40}$/i.test(entry)) {
    provider = 'zenrows';
  } else if (/^[A-Za-z0-9]{65,95}$/.test(entry)) {
    provider = 'scrapingbee';
  }

  let endpointUrl = '';
  let forwardHeaders = options.render
    ? {}
    : buildTruthSocialHeaders(options.userAgent, options.cookies, options.isApi !== false);

  if (provider === 'scrapedo') {
    const params = new URLSearchParams({
      token: apiKey,
      url: targetUrl,
      geoCode: 'us',
    });
    if (options.residential !== false) params.set('super', 'true');
    if (options.render) params.set('render', 'true');
    endpointUrl = `https://api.scrape.do/?${params.toString()}`;
    forwardHeaders = {};
  } else if (provider === 'scrapingbee') {
    const params = new URLSearchParams({
      api_key: apiKey,
      url: targetUrl,
      render_js: options.render ? 'true' : 'false',
      premium_proxy: options.residential !== false ? 'true' : 'false',
      country_code: 'us',
    });
    endpointUrl = `https://app.scrapingbee.com/api/v1/?${params.toString()}`;
    forwardHeaders = {};
  } else if (provider === 'zenrows') {
    const params = new URLSearchParams({
      apikey: apiKey,
      url: targetUrl,
      js_render: options.render ? 'true' : 'false',
      premium_proxy: options.residential !== false ? 'true' : 'false',
      proxy_country: 'us',
    });
    endpointUrl = `https://api.zenrows.com/v1/?${params.toString()}`;
    forwardHeaders = {};
  } else if (provider === 'webscrapingai') {
    const params = new URLSearchParams({
      api_key: apiKey,
      url: targetUrl,
      js: options.render ? 'true' : 'false',
      proxy: options.residential !== false ? 'residential' : 'datacenter',
      country: 'us',
    });
    endpointUrl = `https://api.webscraping.ai/html?${params.toString()}`;
    forwardHeaders = {};
  } else {
    const params = new URLSearchParams({
      api_key: apiKey,
      url: targetUrl,
      country_code: 'us',
      device_type: 'desktop',
    });
    if (options.residential !== false) {
      params.set('premium', 'true');
    }
    if (options.render) {
      params.set('render', 'true');
    } else {
      params.set('keep_headers', 'true');
    }
    endpointUrl = `https://api.scraperapi.com/?${params.toString()}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(endpointUrl, {
      method: 'GET',
      headers: forwardHeaders,
      signal: controller.signal,
    });
    const text = await res.text();
    const hasTargetStatusHeader = Boolean(
      res.headers.get('sa-statuscode') || res.headers.get('x-final-url') || provider !== 'scraperapi'
    );
    const providerLabel = provider === 'scraperapi' ? 'Proxy API' : provider.toUpperCase();
    return {
      status: res.status,
      text,
      hasTargetStatusHeader,
      source: options.render
        ? `CF Render (${providerLabel})`
        : options.residential !== false
          ? `Residential (${providerLabel})`
          : providerLabel,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Direct HTTP/HTTPS CONNECT Tunnel when Custom Proxy Mode is selected in Admin Panel
 */
function fetchViaCustomHttpProxy(targetUrl, proxyUrl, customHeaders = {}, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let proxy;
    let target;
    try {
      proxy = new URL(proxyUrl);
      target = new URL(targetUrl);
    } catch {
      return reject(new Error('Invalid proxy or target URL format'));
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
                hasTargetStatusHeader: true,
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
 * Multi-tier Cloudflare-aware verifier with strict < 8.8s cumulative budget
 */
async function verifyTruthSocialAccount(apiKeys, username, options = {}, startTime = Date.now()) {
  const apiUrl = `https://truthsocial.com/api/v1/accounts/lookup?acct=${encodeURIComponent(username)}`;
  const profileUrl = `https://truthsocial.com/@${encodeURIComponent(username)}`;
  const mode = options.engineMode || 'auto';
  const allowRetry = options.autoRetry !== false;

  const remainingMs = () => Math.max(0, 8800 - (Date.now() - startTime));

  // Custom Proxy Mode (from Admin Panel)
  if (mode === 'custom_proxy') {
    if (!options.proxy) {
      throw new Error('Custom Proxy mode active, but no proxy set in Admin Panel');
    }
    return await fetchViaCustomHttpProxy(
      apiUrl,
      options.proxy,
      { Cookie: options.cookies, 'User-Agent': options.userAgent },
      Math.min(8200, remainingMs())
    );
  }

  let lastResult = null;
  let lastError = null;

  // Loop through configured API keys (supports automatic failover if Key #1 runs out of credits or hits WAF)
  for (let k = 0; k < apiKeys.length; k++) {
    const currentKey = apiKeys[k];
    if (remainingMs() < 1500) break;

    // Tier 1: Direct Residential IP API Lookup (bypasses Cloudflare in ~2-3s)
    if (mode !== 'economy') {
      try {
        const res1 = await singleScraperAttempt(currentKey, apiUrl, Math.min(6200, remainingMs()), {
          ...options,
          residential: true,
          render: false,
          isApi: true,
        });

        const gatewayErr =
          res1.status === 400 || res1.status === 402 || res1.status === 403 || res1.status === 429
            ? detectScraperGatewayError(res1.text, res1.hasTargetStatusHeader)
            : null;

        if (res1.status === 401 || (gatewayErr && (gatewayErr.isCreditExhausted || gatewayErr.isPlanRestriction))) {
          lastResult = {
            ...res1,
            status: res1.status === 401 ? 401 : 429,
            mode: 'api',
            exhaustedKey: currentKey,
            gatewayError: gatewayErr ? gatewayErr.message : 'Invalid API Key (401)',
          };
          continue; // Immediately try next key in pool without wasting time on Tier 2!
        }

        const isJsonBody = res1.text && res1.text.trim().startsWith('{');
        if (
          (res1.status === 200 && isJsonBody) ||
          res1.status === 404 ||
          res1.status === 410
        ) {
          return { ...res1, mode: 'api' };
        }
        lastResult = { ...res1, mode: 'api' };
      } catch (err) {
        lastError = err;
        if (!allowRetry) break;
      }
    }

    // Tier 2: Headless Chrome JS Render fallback if remaining budget allows
    if ((allowRetry || mode === 'economy') && remainingMs() > 2200) {
      try {
        const res2 = await singleScraperAttempt(currentKey, profileUrl, Math.min(5200, remainingMs()), {
          ...options,
          residential: mode === 'cf_bypass',
          render: true,
          isApi: false,
        });

        const gatewayErr2 =
          res2.status === 400 || res2.status === 402 || res2.status === 403 || res2.status === 429
            ? detectScraperGatewayError(res2.text, res2.hasTargetStatusHeader)
            : null;

        if (res2.status === 401 || (gatewayErr2 && (gatewayErr2.isCreditExhausted || gatewayErr2.isPlanRestriction))) {
          lastResult = {
            ...res2,
            status: res2.status === 401 ? 401 : 429,
            mode: 'html',
            exhaustedKey: currentKey,
            gatewayError: gatewayErr2 ? gatewayErr2.message : 'Invalid API Key (401)',
          };
          continue;
        }

        if (
          res2.status === 200 ||
          res2.status === 404 ||
          res2.status === 410
        ) {
          return { ...res2, mode: 'html' };
        }
        lastResult = { ...res2, mode: 'html' };
      } catch (err) {
        lastError = err;
      }
    }

    // If another provider key is queued and enough budget remains, try next key before giving up
    if (k + 1 < apiKeys.length && remainingMs() > 2600) {
      continue;
    }

    break;
  }

  if (lastResult) return lastResult;
  throw lastError || new Error('Request timed out — try 1x Speed');
}

/**
 * Parse SSR/Rendered HTML response from https://truthsocial.com/@username
 */
function parseProfileHtml(html, username, latencyMs) {
  const lower = (html || '').toLowerCase();

  if (
    lower.includes('just a moment...') ||
    lower.includes('attention required! | cloudflare') ||
    lower.includes('cf-browser-verification') ||
    lower.includes('challenges.cloudflare.com') ||
    lower.includes('cf-error-details') ||
    lower.includes('enable javascript and cookies to continue')
  ) {
    const msg = 'Blocked by Cloudflare (403) — Try 1x Speed or Residential Proxy';
    return { username, status: 'error', httpStatus: 403, latencyMs, reason: msg, detail: msg, details: msg };
  }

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

  const ogMatch =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);

  const ogTitle = ogMatch && ogMatch[1] ? ogMatch[1].trim() : '';
  const pageTitle = titleMatch && titleMatch[1] ? titleMatch[1].trim() : '';
  const handleNeedle = `@${username.toLowerCase()}`;
  const acctNeedle = `"acct":"${username.toLowerCase()}"`;
  const userNeedle = `"username":"${username.toLowerCase()}"`;

  if (
    ogTitle.toLowerCase().includes(handleNeedle) ||
    pageTitle.toLowerCase().includes(handleNeedle) ||
    lower.includes(acctNeedle) ||
    lower.includes(userNeedle)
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
      return jsonResponse({
        username: '',
        status: 'error',
        httpStatus: 400,
        latencyMs: Date.now() - start,
        reason: 'Invalid username or profile link',
        detail: 'Invalid username or profile link',
        details: 'Invalid username or profile link',
      });
    }

    // Load Global Cloud Config (saved from Admin Panel on any PC/Browser)
    const cloudConfig = await loadGlobalCloudConfig(event);
    const cloudKeys = cloudConfig && Array.isArray(cloudConfig.apiKeys) ? cloudConfig.apiKeys : [];
    const cloudProxies = cloudConfig && Array.isArray(cloudConfig.proxies) ? cloudConfig.proxies : [];
    const envKeys = String(process.env.SCRAPER_API_KEYS || process.env.SCRAPER_API_KEY || '')
      .split(/[\r\n,]+/)
      .map((k) => k.trim())
      .filter(Boolean);

    const effectiveEngineMode =
      body.engineMode && body.engineMode !== 'auto'
        ? body.engineMode
        : (cloudConfig && cloudConfig.engineMode) || body.engineMode || 'auto';

    // Priority: 1. Global Cloud Admin Keys (when saved in Blobs) -> 2. Client Keys -> 3. Netlify Env Keys
    const rawKeyList =
      cloudKeys.length > 0
        ? cloudKeys
        : Array.isArray(body.apiKeys) && body.apiKeys.length > 0
          ? body.apiKeys
          : body.hasAdminKeys
            ? []
            : body.apiKey
              ? [String(body.apiKey).trim()]
              : envKeys;

    const effectiveProxy =
      body.proxy || (cloudProxies.length > 0 ? cloudProxies[Math.floor(Math.random() * cloudProxies.length)] : '');
    const effectiveCookies = body.cookies || (cloudConfig && cloudConfig.cookies) || '';
    const effectiveUserAgent = body.userAgent || (cloudConfig && cloudConfig.userAgent) || '';
    const effectiveAutoRetry =
      typeof body.autoRetry === 'boolean'
        ? body.autoRetry
        : cloudConfig
          ? cloudConfig.autoRetry !== false
          : true;

    if (rawKeyList.length === 0 && effectiveEngineMode !== 'custom_proxy') {
      const msg = 'Missing API Key(s) — Open Admin Panel (5x Logo Click) & Save Keys once';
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

    const keysToTry = effectiveEngineMode === 'custom_proxy' ? [''] : rawKeyList.slice(0, 3);
    const result = await verifyTruthSocialAccount(
      keysToTry,
      username,
      {
        proxy: effectiveProxy,
        cookies: effectiveCookies,
        userAgent: effectiveUserAgent,
        autoRetry: effectiveAutoRetry,
        engineMode: effectiveEngineMode,
      },
      start
    );

    const latencyMs = Date.now() - start;
    const code = result.status;
    const exhaustedKey = result.exhaustedKey || null;

    if (code === 200) {
      if (result.mode === 'html') {
        return jsonResponse(parseProfileHtml(result.text, username, latencyMs));
      }

      const data = parseApiJson(result.text);
      if (data && typeof data === 'object') {
        if (
          data.suspended === true ||
          data.deactivated === true ||
          (typeof data.error === 'string' && data.error.toLowerCase().includes('record not found'))
        ) {
          const msg = 'Account Suspended / Not Found (API)';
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
          const followers =
            typeof data.followers_count === 'number'
              ? ` • ${data.followers_count.toLocaleString()} followers`
              : '';
          const msg = `Live — @${data.username || username}${followers}`;
          return jsonResponse({
            username: data.username || username,
            status: 'live',
            httpStatus: code,
            latencyMs,
            detail: msg,
            details: msg,
          });
        }
      }

      return jsonResponse(parseProfileHtml(result.text, username, latencyMs));
    }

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

    if (code === 401) {
      const msg = 'Invalid API Key (401) — Auto-skipped';
      return jsonResponse({
        username,
        status: 'error',
        httpStatus: code,
        latencyMs,
        exhaustedKey,
        reason: msg,
        detail: msg,
        details: msg,
      });
    }

    if (code === 403) {
      const gatewayInfo =
        result.gatewayError ||
        detectScraperGatewayError(result.text, result.hasTargetStatusHeader)?.message;
      const msg = gatewayInfo || 'Blocked by Cloudflare (403) — Try 1x Speed or New Key';
      return jsonResponse({
        username,
        status: 'error',
        httpStatus: code,
        latencyMs,
        exhaustedKey,
        reason: msg,
        detail: msg,
        details: msg,
      });
    }

    if (code === 429) {
      const gatewayInfo =
        result.gatewayError ||
        detectScraperGatewayError(result.text, result.hasTargetStatusHeader)?.message;
      const msg = gatewayInfo || 'Rate / Credit Limit (429) — Rotating Next Key';
      return jsonResponse({
        username,
        status: 'error',
        httpStatus: code,
        latencyMs,
        exhaustedKey,
        reason: msg,
        detail: msg,
        details: msg,
      });
    }

    const fallbackGatewayInfo =
      result.gatewayError ||
      detectScraperGatewayError(result.text, result.hasTargetStatusHeader)?.message;
    const msg = fallbackGatewayInfo || `Upstream HTTP ${code}`;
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
    const msg =
      err.name === 'AbortError'
        ? 'API timeout (retry at 1x speed)'
        : err.message || 'API request error';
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
