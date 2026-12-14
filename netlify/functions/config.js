/**
 * Netlify Serverless Function: Global Cloud Admin Config Sync
 * Stores admin settings (API keys, proxies, engine mode, cookies) centrally in Netlify Blobs
 * so saving once in any browser/PC automatically syncs to all PCs & browsers globally.
 */

const { getStore, connectLambda } = require('@netlify/blobs');

const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Passcode',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || 'Emrankaboom69';
const STORE_NAME = 'truth-verifier-global';
const CONFIG_KEY = 'admin-settings';

function getEnvFallbackConfig() {
  const envKeys = String(process.env.SCRAPER_API_KEYS || process.env.SCRAPER_API_KEY || '')
    .split(/[\r\n,]+/)
    .map((k) => k.trim())
    .filter(Boolean);

  return {
    apiKeys: envKeys,
    engineMode: 'auto',
    autoRetry: true,
    proxies: [],
    cookies: '',
    userAgent: '',
    updatedAt: null,
  };
}

function getBlobStore(event) {
  try {
    if (event && event.blobs) {
      connectLambda(event);
    }
  } catch {
    // Ignore if already initialized
  }
  return getStore({ name: STORE_NAME, consistency: 'strong' });
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }

  let stored = null;
  try {
    const store = getBlobStore(event);
    stored = await store.get(CONFIG_KEY, { type: 'json' });
  } catch {
    stored = null;
  }

  const baseConfig = stored && typeof stored === 'object' ? stored : getEnvFallbackConfig();

  // GET: Return public status (keys masked) OR full settings when valid Admin Passcode header is sent
  if (event.httpMethod === 'GET') {
    const providedPass =
      event.headers['x-admin-passcode'] ||
      event.headers['X-Admin-Passcode'] ||
      '';

    const isAdmin = providedPass === ADMIN_PASSCODE;

    if (isAdmin) {
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          ok: true,
          authorized: true,
          config: {
            apiKeys: Array.isArray(baseConfig.apiKeys) ? baseConfig.apiKeys : [],
            engineMode: baseConfig.engineMode || 'auto',
            autoRetry: baseConfig.autoRetry !== false,
            proxies: Array.isArray(baseConfig.proxies) ? baseConfig.proxies : [],
            cookies: baseConfig.cookies || '',
            userAgent: baseConfig.userAgent || '',
            updatedAt: baseConfig.updatedAt || null,
          },
        }),
      };
    }

    // Non-admin browsers never see raw API keys or passwords—only readiness count & public engine settings
    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        ok: true,
        authorized: false,
        hasCloudKeys: Array.isArray(baseConfig.apiKeys) && baseConfig.apiKeys.length > 0,
        keyCount: Array.isArray(baseConfig.apiKeys) ? baseConfig.apiKeys.length : 0,
        hasCloudProxies: Array.isArray(baseConfig.proxies) && baseConfig.proxies.length > 0,
        engineMode: baseConfig.engineMode || 'auto',
        autoRetry: baseConfig.autoRetry !== false,
        updatedAt: baseConfig.updatedAt || null,
      }),
    };
  }

  // POST: Save new settings globally (requires Admin Passcode)
  if (event.httpMethod === 'POST') {
    let body = {};
    try {
      body = event.body ? JSON.parse(event.body) : {};
    } catch {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ ok: false, error: 'Invalid JSON payload' }),
      };
    }

    const providedPass =
      body.passcode ||
      event.headers['x-admin-passcode'] ||
      event.headers['X-Admin-Passcode'] ||
      '';

    if (providedPass !== ADMIN_PASSCODE) {
      return {
        statusCode: 401,
        headers: CORS_HEADERS,
        body: JSON.stringify({ ok: false, error: 'Unauthorized: Invalid Admin Passcode' }),
      };
    }

    const incoming = body.config && typeof body.config === 'object' ? body.config : {};
    const cleanConfig = {
      apiKeys: Array.isArray(incoming.apiKeys)
        ? incoming.apiKeys.map((k) => String(k).trim()).filter(Boolean)
        : [],
      engineMode: ['auto', 'cf_bypass', 'economy', 'custom_proxy'].includes(incoming.engineMode)
        ? incoming.engineMode
        : 'auto',
      autoRetry: incoming.autoRetry !== false,
      proxies: Array.isArray(incoming.proxies)
        ? incoming.proxies.map((p) => String(p).trim()).filter(Boolean)
        : [],
      cookies: typeof incoming.cookies === 'string' ? incoming.cookies.trim() : '',
      userAgent: typeof incoming.userAgent === 'string' ? incoming.userAgent.trim() : '',
      updatedAt: new Date().toISOString(),
    };

    try {
      const store = getBlobStore(event);
      await store.setJSON(CONFIG_KEY, cleanConfig);

      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          ok: true,
          savedToCloud: true,
          config: cleanConfig,
        }),
      };
    } catch (err) {
      return {
        statusCode: 500,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          ok: false,
          error: `Cloud storage error: ${err.message}`,
        }),
      };
    }
  }

  return {
    statusCode: 405,
    headers: CORS_HEADERS,
    body: JSON.stringify({ ok: false, error: 'Method not allowed' }),
  };
};
