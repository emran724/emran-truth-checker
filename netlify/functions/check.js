const fetch = require("node-fetch");
const { createProxyAgent, CORS_HEADERS } = require("./_proxy");

const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
];

function extractUsername(input) {
  if (!input || typeof input !== "string") return null;
  let clean = input.trim();
  try {
    if (/^https?:\/\//i.test(clean)) {
      const u = new URL(clean);
      if (!/truthsocial\.com$/i.test(u.hostname.replace(/^www\./i, ""))) {
        return null;
      }
      const seg = u.pathname.split("/").filter(Boolean)[0] || "";
      clean = seg.replace(/^@+/, "");
    } else {
      clean = clean.replace(/^@+/, "");
    }
  } catch {
    return null;
  }
  if (!/^[a-zA-Z0-9_]{1,40}$/.test(clean)) return null;
  return clean;
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: CORS_HEADERS, body: "" };
  }
  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      headers: CORS_HEADERS,
      body: JSON.stringify({ status: "error", reason: "Method not allowed" })
    };
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return {
      statusCode: 400,
      headers: CORS_HEADERS,
      body: JSON.stringify({ status: "error", reason: "Invalid JSON" })
    };
  }

  const username = extractUsername(body.username || body.url || "");
  if (!username) {
    return {
      statusCode: 400,
      headers: CORS_HEADERS,
      body: JSON.stringify({ status: "error", reason: "Invalid Truth Social username or URL" })
    };
  }

  const proxyRaw = body.proxy || "";
  const protocol = body.protocol || "http";
  const start = Date.now();

  try {
    const { agent } = createProxyAgent(proxyRaw, protocol);
    const ua = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);

    const apiUrl = `https://truthsocial.com/api/v1/accounts/lookup?acct=${encodeURIComponent(username)}`;
    const res = await fetch(apiUrl, {
      method: "GET",
      agent: agent || undefined,
      signal: controller.signal,
      headers: {
        "User-Agent": ua,
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": `https://truthsocial.com/@${username}`,
        "Origin": "https://truthsocial.com",
        "Cache-Control": "no-cache"
      }
    });
    clearTimeout(timer);

    const latencyMs = Date.now() - start;
    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const rawText = await res.text();

    // Detect Cloudflare challenge / bot block (NEVER fake as Live or Suspended)
    const isCloudflareHtml =
      contentType.includes("text/html") ||
      rawText.includes("Just a moment...") ||
      rawText.includes("cf-browser-verification") ||
      rawText.includes("challenge-platform") ||
      res.headers.get("cf-mitigated") === "challenge";

    if (res.status === 403 || res.status === 429 || isCloudflareHtml) {
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          username,
          status: "error",
          httpStatus: res.status,
          latencyMs,
          reason: res.status === 429
            ? "Rate Limited (429) — Rotate proxy or increase delay"
            : `Cloudflare Blocked (HTTP ${res.status}) — Switch residential proxy`
        })
      };
    }

    // Genuine 200 OK JSON response
    if (res.status === 200 && contentType.includes("application/json")) {
      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        return {
          statusCode: 200,
          headers: CORS_HEADERS,
          body: JSON.stringify({
            username,
            status: "error",
            httpStatus: 200,
            latencyMs,
            reason: "Unexpected non-JSON response"
          })
        };
      }

      if (data && data.id) {
        if (data.suspended === true) {
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify({
              username,
              status: "suspended",
              httpStatus: 200,
              latencyMs,
              detail: "Account Suspended (API flag)",
              displayName: data.display_name || "",
              followers: typeof data.followers_count === "number" ? data.followers_count : null
            })
          };
        }

        return {
          statusCode: 200,
          headers: CORS_HEADERS,
          body: JSON.stringify({
            username,
            status: "live",
            httpStatus: 200,
            latencyMs,
            detail: data.verified ? "Verified Active Profile" : "Active Profile",
            displayName: data.display_name || username,
            followers: typeof data.followers_count === "number" ? data.followers_count : null,
            verified: Boolean(data.verified)
          })
        };
      }
    }

    // Genuine 404 / 410 from Truth Social API (Suspended / Removed / Not Found)
    if ((res.status === 404 || res.status === 410) && contentType.includes("application/json")) {
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          username,
          status: "suspended",
          httpStatus: res.status,
          latencyMs,
          detail: res.status === 410 ? "Suspended / Gone (410)" : "Suspended / Not Found (404)"
        })
      };
    }

    // Any other status (5xx, unexpected) -> Error (never fake)
    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        username,
        status: "error",
        httpStatus: res.status,
        latencyMs,
        reason: `Upstream HTTP ${res.status}`
      })
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const msg = err.name === "AbortError"
      ? "Proxy timeout (14s)"
      : (err.message || "Proxy connection error");
    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        username,
        status: "error",
        httpStatus: 0,
        latencyMs,
        reason: msg
      })
    };
  }
};
