function extractUsername(input) {
  if (!input) return '';
  let str = String(input).trim();
  str = str.replace(/^https?:\/\/(www\.)?truthsocial\.com\//i, '');
  str = str.split('?')[0].split('#')[0].split('/')[0];
  str = str.replace(/^@+/, '').trim();
  return str;
}

const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

async function fetchViaScraperApi(apiKey, targetUrl, usePremium = false) {
  const endpoint = new URL('https://api.scraperapi.com/');
  endpoint.searchParams.set('api_key', apiKey);
  endpoint.searchParams.set('url', targetUrl);
  endpoint.searchParams.set('country_code', 'us');
  if (usePremium) {
    endpoint.searchParams.set('premium', 'true');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);

  try {
    const res = await fetch(endpoint.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const text = await res.text();
    return { status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }

  const start = Date.now();
  let username = '';

  try {
    const body = JSON.parse(event.body || '{}');
    const rawTarget = body.username || body.url || body.profileUrl || body.link || '';
    username = extractUsername(rawTarget);

    if (!username) {
      const msg = 'Invalid username or profile link';
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          username: '',
          status: 'error',
          httpStatus: 0,
          latencyMs: Date.now() - start,
          reason: msg,
          detail: msg,
          details: msg,
        }),
      };
    }

    const apiKey = (body.apiKey || process.env.SCRAPER_API_KEY || '').trim();
    if (!apiKey) {
      const msg = 'Missing SCRAPER_API_KEY in Netlify';
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          username,
          status: 'error',
          httpStatus: 0,
          latencyMs: Date.now() - start,
          reason: msg,
          detail: msg,
          details: msg,
        }),
      };
    }

    const targetUrl = `https://truthsocial.com/api/v1/accounts/lookup?acct=${encodeURIComponent(username)}`;

    let result = await fetchViaScraperApi(apiKey, targetUrl, false);
    if (result.status === 403) {
      result = await fetchViaScraperApi(apiKey, targetUrl, true);
    }

    const latencyMs = Date.now() - start;
    const code = result.status;

    if (code === 200) {
      try {
        const data = JSON.parse(result.text);
        if (data.suspended === true) {
          const msg = 'Account Suspended (API)';
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify({
              username: data.username || username,
              status: 'suspended',
              httpStatus: code,
              latencyMs,
              detail: msg,
              details: msg,
            }),
          };
        }
        const followers = typeof data.followers_count === 'number' ? data.followers_count : 0;
        const msg = `Live — @${data.username || username} (${followers.toLocaleString()} followers)`;
        return {
          statusCode: 200,
          headers: CORS_HEADERS,
          body: JSON.stringify({
            username: data.username || username,
            status: 'live',
            httpStatus: code,
            latencyMs,
            detail: msg,
            details: msg,
          }),
        };
      } catch {
        const msg = 'Non-JSON response (Cloudflare challenge page)';
        return {
          statusCode: 200,
          headers: CORS_HEADERS,
          body: JSON.stringify({
            username,
            status: 'error',
            httpStatus: code,
            latencyMs,
            reason: msg,
            detail: msg,
            details: msg,
          }),
        };
      }
    }

    if (code === 404 || code === 410) {
      const msg = code === 410 ? 'Suspended / Gone (410)' : 'Suspended / Not Found (404)';
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          username,
          status: 'suspended',
          httpStatus: code,
          latencyMs,
          detail: msg,
          details: msg,
        }),
      };
    }

    if (code === 401 || code === 403) {
      const msg = code === 401 ? 'Invalid ScraperAPI Key' : 'Blocked by Cloudflare (403)';
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          username,
          status: 'error',
          httpStatus: code,
          latencyMs,
          reason: msg,
          detail: msg,
          details: msg,
        }),
      };
    }

    if (code === 429) {
      const msg = 'API Rate Limit / Credits Exhausted (429)';
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          username,
          status: 'error',
          httpStatus: code,
          latencyMs,
          reason: msg,
          detail: msg,
          details: msg,
        }),
      };
    }

    const msg = `Upstream HTTP ${code}`;
    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        username,
        status: 'error',
        httpStatus: code,
        latencyMs,
        reason: msg,
        detail: msg,
        details: msg,
      }),
    };
  } catch (err) {
    const msg = err.name === 'AbortError' ? 'API timeout (20s)' : (err.message || 'API request error');
    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        username,
        status: 'error',
        httpStatus: 0,
        latencyMs: Date.now() - start,
        reason: msg,
        detail: msg,
        details: msg,
      }),
    };
  }
};
