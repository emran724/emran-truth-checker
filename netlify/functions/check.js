/**
 * Netlify Serverless Function: Truth Social Account Verifier
 * Features:
 * - Multi-attempt automatic IP rotation on Cloudflare 403 blocks & timeouts
 * - Optimized timeouts (<10s total) to prevent Netlify function sandbox timeouts
 * - Supports Admin Panel overrides (apiKey, cookies, userAgent, autoRetry)
 * - Zero external dependencies (uses Node 18+ built-in fetch)
 */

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
 * Perform a single request through ScraperAPI with AbortController timeout
 */
async function singleScraperAttempt(apiKey, targetUrl, timeoutMs, options = {}) {
  const endpoint = new URL('https://api.scraperapi.com/');
  endpoint.searchParams.set('api_key', apiKey);
  endpoint.searchParams.set('url', targetUrl);
  endpoint.searchParams.set('country_code', 'us');

  const customHeaders = {
    Accept: 'application/json, text/plain, */*',
  };

  // Forward custom cookies or User-Agent if configured in Admin Panel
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
    return { status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Smart retry wrapper:
 * Automatically rotates to a fresh US IP if Cloudflare returns 403 or request stalls
 */
async function fetchWithSmartRetry(apiKey, targetUrl, options = {}) {
  const allowRetry = options.autoRetry !== false;
  const startedAt = Date.now();
  let lastResult = null;
  let lastError = null;

  // Attempt 1
  try {
    const first = await singleScraperAttempt(apiKey, targetUrl, 4800, options);
    if (first.status === 200 || first.status === 404 || first.status === 410 || first.status === 401) {
      return first;
    }
    lastResult = first;
  } catch (err) {
    lastError = err;
    if (!allowRetry) throw err;
  }

  if (!allowRetry) {
    if (lastResult) return lastResult;
    throw lastError;
  }

  // Attempt 2 with fresh IP
  await new Promise((resolve) => setTimeout(resolve, 350));
  try {
    const second = await singleScraperAttempt(apiKey, targetUrl, 4500, options);
    if (second.status === 200 || second.status === 404 || second.status === 410 || second.status === 401) {
      return second;
    }
    lastResult = second;
  } catch (err) {
    lastError = err;
  }

  // Attempt 3 if previous 403 responses were fast (< 4 seconds elapsed total)
  if (lastResult && lastResult.status === 403 && Date.now() - startedAt < 4000) {
    await new Promise((resolve) => setTimeout(resolve, 350));
    try {
      const third = await singleScraperAttempt(apiKey, targetUrl, 4200, options);
      return third;
    } catch (err) {
      lastError = err;
    }
  }

  if (lastResult) return lastResult;
  throw lastError || new Error('API request failed after retries');
}

/**
 * Helper to build standardized HTTP 200 JSON responses for the frontend
 */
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
    if (!apiKey) {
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

    const targetUrl = `https://truthsocial.com/api/v1/accounts/lookup?acct=${encodeURIComponent(username)}`;
    const result = await fetchWithSmartRetry(apiKey, targetUrl, {
      cookies: body.cookies,
      userAgent: body.userAgent,
      autoRetry: body.autoRetry,
    });

    const latencyMs = Date.now() - start;
    const code = result.status;

    // 200 OK: Parse Truth Social account JSON
    if (code === 200) {
      try {
        const data = JSON.parse(result.text);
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
          const msg = `Live — @${data.username || username} (${followers.toLocaleString()} followers)`;
          return jsonResponse({
            username: data.username || username,
            status: 'live',
            httpStatus: code,
            latencyMs,
            detail: msg,
            details: msg,
          });
        }

        const msg = 'Unexpected API payload';
        return jsonResponse({
          username,
          status: 'error',
          httpStatus: code,
          latencyMs,
          reason: msg,
          detail: msg,
          details: msg,
        });
      } catch {
        const msg = 'Cloudflare HTML challenge (Retry)';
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
    }

    // 404 / 410: Account does not exist or is suspended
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

    // 401: Invalid ScraperAPI Key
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

    // 403: Cloudflare WAF Block after retries
    if (code === 403) {
      const msg = 'Blocked by Cloudflare (403) — Try 1x speed or Retry';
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

    // 429: Rate limit or exhausted credits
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
    const msg = err.name === 'AbortError' ? 'API timeout (retry failed)' : (err.message || 'API request error');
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
