const { HttpsProxyAgent } = require("https-proxy-agent");
const { SocksProxyAgent } = require("socks-proxy-agent");

function parseProxyLine(raw, defaultProtocol = "http") {
  if (!raw || typeof raw !== "string") return null;
  let line = raw.trim();
  if (!line) return null;

  // Already has protocol prefix: http://, https://, socks5://, socks5h://, socks4://
  if (/^(https?|socks5h?|socks4):\/\//i.test(line)) {
    return line;
  }

  const proto = (defaultProtocol || "http").toLowerCase();
  const scheme = proto === "socks5" ? "socks5h" : proto;

  // Format: user:pass@host:port
  if (line.includes("@")) {
    return `${scheme}://${line}`;
  }

  // Format: host:port:user:pass
  const parts = line.split(":");
  if (parts.length === 4) {
    const [host, port, user, pass] = parts;
    return `${scheme}://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
  }

  // Format: host:port
  if (parts.length === 2) {
    const [host, port] = parts;
    return `${scheme}://${host}:${port}`;
  }

  return `${scheme}://${line}`;
}

function createProxyAgent(proxyRaw, protocol = "http") {
  const proxyUrl = parseProxyLine(proxyRaw, protocol);
  if (!proxyUrl) return { agent: null, proxyUrl: null };

  const lower = proxyUrl.toLowerCase();
  if (lower.startsWith("socks")) {
    return { agent: new SocksProxyAgent(proxyUrl), proxyUrl };
  }
  return { agent: new HttpsProxyAgent(proxyUrl), proxyUrl };
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8"
};

module.exports = { parseProxyLine, createProxyAgent, CORS_HEADERS };
