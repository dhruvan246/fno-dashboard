/**
 * Live quotes for the NSE F&O dashboard — a Cloudflare Worker (free plan is enough).
 *
 * The dashboard page can't call Yahoo Finance directly (Yahoo doesn't allow other
 * websites to read its data from the browser), so this small worker fetches the prices
 * and hands them to the page.
 *
 *   GET /quotes?s=VEDL,RELIANCE,TCS     (up to 50 NSE symbols, without ".NS")
 *   -> { "t": 1765263000000, "src": "yahoo-quote",
 *        "q": { "VEDL": { "p": 242.35, "pc": 246.0, "t": 1765187999, "st": "REGULAR" }, ... } }
 *
 *   p = last traded price, pc = previous day's close, t = time of last trade (unix seconds),
 *   st = Yahoo market state (PRE / REGULAR / POST / CLOSED).
 *
 * Deploy: Cloudflare dashboard -> Workers & Pages -> Create -> Worker -> paste this file -> Deploy.
 */

const ALLOWED_ORIGINS = [
  "https://dhruvan246.github.io",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
];
const MAX_SYMBOLS = 50;       // free plan allows 50 outgoing requests per call (matters for the fallback)
const CACHE_SECONDS = 4;      // viewers polling at the same time share one Yahoo fetch
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

let session = null;           // { cookie, crumb, at } — reused while this worker instance stays warm

function cors(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Vary": "Origin",
  };
}

function json(body, status, origin, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...cors(origin), ...extra },
  });
}

async function getSession(force = false) {
  if (!force && session && Date.now() - session.at < 30 * 60 * 1000) return session;
  const r1 = await fetch("https://fc.yahoo.com/", { headers: { "User-Agent": UA }, redirect: "manual" });
  const raw = typeof r1.headers.getSetCookie === "function"
    ? r1.headers.getSetCookie()
    : [r1.headers.get("set-cookie") || ""];
  const cookie = raw.map(c => c.split(";")[0]).filter(Boolean).join("; ");
  if (!cookie) throw new Error("no Yahoo cookie");
  const r2 = await fetch("https://query2.finance.yahoo.com/v1/test/getcrumb", {
    headers: { "User-Agent": UA, "Cookie": cookie },
  });
  const crumb = (await r2.text()).trim();
  if (!r2.ok || !crumb || crumb.length > 40 || crumb.includes("<")) throw new Error("no Yahoo crumb");
  session = { cookie, crumb, at: Date.now() };
  return session;
}

// One request for all symbols (needs Yahoo's cookie + crumb).
async function viaQuote(symbols) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = await getSession(attempt > 0);
    const url = "https://query2.finance.yahoo.com/v7/finance/quote?symbols=" +
      encodeURIComponent(symbols.map(x => x + ".NS").join(",")) +
      "&fields=regularMarketPrice,regularMarketPreviousClose,regularMarketTime,marketState" +
      "&crumb=" + encodeURIComponent(s.crumb);
    const r = await fetch(url, { headers: { "User-Agent": UA, "Cookie": s.cookie } });
    if (r.status === 401 || r.status === 403) continue;          // stale crumb -> refresh once
    if (!r.ok) throw new Error("quote HTTP " + r.status);
    const data = await r.json();
    const q = {};
    for (const it of data?.quoteResponse?.result || []) {
      if (it.regularMarketPrice == null) continue;
      q[it.symbol.replace(/\.NS$/, "")] = {
        p: it.regularMarketPrice,
        pc: it.regularMarketPreviousClose ?? null,
        t: it.regularMarketTime ?? null,
        st: it.marketState ?? null,
      };
    }
    if (Object.keys(q).length) return q;
    throw new Error("quote returned no prices");
  }
  throw new Error("quote unauthorised");
}

// Fallback: one request per symbol (no crumb needed).
async function viaChart(symbols) {
  const q = {};
  await Promise.all(symbols.map(async sym => {
    try {
      const r = await fetch(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym + ".NS")}?range=1d&interval=1d`,
        { headers: { "User-Agent": UA } });
      if (!r.ok) return;
      const m = (await r.json())?.chart?.result?.[0]?.meta;
      if (!m || m.regularMarketPrice == null) return;
      q[sym] = {
        p: m.regularMarketPrice,
        pc: m.chartPreviousClose ?? m.previousClose ?? null,
        t: m.regularMarketTime ?? null,
        st: null,
      };
    } catch (_) { /* skip this symbol */ }
  }));
  return q;
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(origin) });

    const url = new URL(request.url);
    if (url.pathname !== "/quotes") return json({ error: "use /quotes?s=SYM1,SYM2" }, 404, origin);

    const symbols = [...new Set((url.searchParams.get("s") || "")
      .toUpperCase().split(",").map(x => x.trim())
      .filter(x => /^[A-Z0-9&\-]{1,20}$/.test(x)))];
    if (!symbols.length) return json({ error: "no symbols" }, 400, origin);
    if (symbols.length > MAX_SYMBOLS) return json({ error: `max ${MAX_SYMBOLS} symbols per call` }, 400, origin);

    // Short shared cache so many viewers don't each hit Yahoo.
    const cache = caches.default;
    const cacheKey = new Request("https://cache.local/quotes?s=" + symbols.slice().sort().join(","));
    const hit = await cache.match(cacheKey);
    if (hit) {
      const body = await hit.text();
      return new Response(body, { headers: { "Content-Type": "application/json", ...cors(origin), "X-Cache": "HIT" } });
    }

    let q = {}, src = "yahoo-quote", err = null;
    try { q = await viaQuote(symbols); }
    catch (e) { err = String(e.message || e); src = "yahoo-chart"; q = await viaChart(symbols); }

    if (!Object.keys(q).length) return json({ error: "no data from Yahoo", detail: err }, 502, origin);

    const body = JSON.stringify({ t: Date.now(), src, q });
    ctx.waitUntil(cache.put(cacheKey, new Response(body, {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${CACHE_SECONDS}` },
    })));
    return new Response(body, { headers: { "Content-Type": "application/json", ...cors(origin), "X-Cache": "MISS" } });
  },
};
