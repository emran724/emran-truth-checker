const fetch = require("node-fetch");
const { createProxyAgent, CORS_HEADERS } = require("./_proxy");

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: CORS_HEADERS, body: "" };
  }
  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      headers: CORS_HEADERS,
      body: JSON.stringify({ ok: false, error: "Method not allowed" })
    };
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return {
      statusCode: 400,
      headers: CORS_HEADERS,
      body: JSON.stringify({ ok: false, error: "Invalid JSON body" })
    };
  }

  const { proxy, protocol } = body;
  if (!proxy || !proxy.trim()) {
    return {
      statusCode: 400,
      headers: CORS_HEADERS,
      body: JSON.stringify({ ok: false, error: "Proxy is required" })
    };
  }

  const start = Date.now();
  try {
    const { agent } = createProxyAgent(proxy, protocol || "http");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);

    const res = await fetch("https://ipwho.is/", {
      method: "GET",
      agent,
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "application/json"
      }
    });
    clearTimeout(timer);

    const latencyMs = Date.now() - start;
    const data = await res.json();

    if (!res.ok || data.success === false) {
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          ok: false,
          latencyMs,
          error: data.message || `HTTP ${res.status}`
        })
      };
    }

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        ok: true,
        ip: data.ip || "Unknown",
        country: data.country || "Unknown",
        countryCode: data.country_code || "",
        city: data.city || "",
        isp: (data.connection && (data.connection.isp || data.connection.org)) || "Unknown",
        latencyMs
      })
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const msg = err.name === "AbortError" ? "Proxy timed out (12s)" : (err.message || "Proxy connection failed");
    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        ok: false,
        latencyMs,
        error: msg
      })
    };
  }
};
