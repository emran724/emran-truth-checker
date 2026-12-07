function formatProxyUrl(rawProxy, protocol = 'http') {
  if (!rawProxy || typeof rawProxy !== 'string') return undefined;
  const trimmed = rawProxy.trim();
  if (!trimmed) return undefined;

  if (/^(https?|socks5h?):\/\//i.test(trimmed)) {
    return trimmed;
  }

  const proto = (protocol || 'http').toLowerCase().replace('://', '');
  const scheme = proto === 'socks5' ? 'socks5h' : proto;

  if (trimmed.includes('@')) {
    return `${scheme}://${trimmed}`;
  }

  const parts = trimmed.split(':');
  if (parts.length === 4) {
    const [host, port, user, pass] = parts;
    return `${scheme}://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
  }
  if (parts.length === 2) {
    return `${scheme}://${parts[0]}:${parts[1]}`;
  }

  return `${scheme}://${trimmed}`;
}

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
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          username: '',
          status: 'error',
          httpStatus: 0,
          latencyMs: Date.now() - start,
          reason: 'Invalid username or profile link',
        }),
      };
    }

    const proxyStr = body.proxy || body.proxyUrl || '';
    const proxyType = body.proxyType || body.protocol || 'http';
    const proxyUrl = formatProxyUrl(proxyStr, proxyType);

    const { gotScraping } = await
