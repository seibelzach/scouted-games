// Cloudflare Pages Function
// Lives at the URL path: /api/steam-reviews
//
// Why this exists: Steam's review endpoint (store.steampowered.com/appreviews)
// now refuses requests coming from Google's shared IPs — which is where Google
// Apps Script runs — so the sheet's "Fill Steam scores + counts" started getting
// an "Access Denied" page instead of review JSON. This small helper runs on
// Cloudflare's network (a Cloudflare IP, which Steam still answers), fetches the
// reviews for one game, and hands the JSON back to the sheet from your own
// domain. Same pattern as the giveaways + games proxies; the Apps Script calls
// this instead of calling Steam directly.
//
// Usage:   /api/steam-reviews?appid=3597200
//          /api/steam-reviews?appid=3597200&debug=1   <- shows what Steam returned
//
// Returns (always HTTP 200 so Cloudflare never substitutes its own 502 page and
// the sheet can always read the body):
//   success 1 -> { "success": 1, "query_summary": { "total_reviews": N,
//                  "total_positive": N, ... } }   (Steam's object, passed through)
//   failure   -> { "success": 0, "error": "..." }  (sheet treats as "no data")

export async function onRequest(context) {
  const reqUrl = new URL(context.request.url);
  const appid = (reqUrl.searchParams.get("appid") || "").trim();
  const debug = reqUrl.searchParams.get("debug") === "1";

  // This endpoint proxies Steam reviews and nothing else — only numeric app IDs.
  if (!/^\d+$/.test(appid)) {
    return json({ success: 0, error: "bad or missing appid" });
  }

  const upstream =
    "https://store.steampowered.com/appreviews/" + appid +
    "?json=1&language=all&purchase_type=all&num_per_page=0&filter=all&review_type=all";

  // Hard timeout: if Steam hangs, abort and return JSON rather than letting the
  // request sit until Cloudflare's gateway kills it (which shows as a 502 page).
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  let status = 0, body = "", finalUrl = "", redirected = false;
  try {
    const res = await fetch(upstream, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
          "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
        // Look like a real browsing session: clear the age gate and come "from"
        // the game's own store page. Without these Steam redirects a bare
        // datacenter request to its storefront homepage (HTTP 200, HTML).
        "Referer": "https://store.steampowered.com/app/" + appid + "/",
        "Cookie": "birthtime=568022401; lastagecheckage=1-January-1988; " +
                  "mature_content=1; wants_mature_content=1; Steam_Language=english",
      },
    });
    status = res.status;
    finalUrl = res.url || "";
    redirected = !!res.redirected;
    body = await res.text();
  } catch (err) {
    clearTimeout(timer);
    return json({ success: 0, error: "fetch failed: " + String(err) });
  }
  clearTimeout(timer);

  // Debug mode: report exactly what Steam gave Cloudflare, so we can see whether
  // the IP approach works and whether we're being redirected. Never cached.
  if (debug) {
    return json({
      debug: true,
      upstream_status: status,
      redirected: redirected,
      final_url: finalUrl,
      looks_json: /^\s*\{/.test(body),
      first_200_chars: body.slice(0, 200),
    });
  }

  let data = null;
  try { data = JSON.parse(body); } catch (e) { /* not JSON (HTML block page, etc.) */ }

  if (status !== 200 || !data || data.success !== 1 || !data.query_summary) {
    return json({ success: 0, error: "upstream " + status });
  }

  // Success: pass Steam's response through verbatim. The sheet reads the same
  // query_summary fields it always has (total_reviews, total_positive).
  return json(data, 1800);   // cache good answers at the edge for 30 min
}

// Always HTTP 200. cacheSeconds > 0 sets an edge/browser cache window (only used
// for successful answers); omit it for errors and debug so they're never cached.
function json(data, cacheSeconds) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "cache-control": cacheSeconds ? "public, max-age=" + cacheSeconds : "no-store",
  };
  return new Response(JSON.stringify(data), { status: 200, headers });
}
