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
// Returns: Steam's own appreviews JSON, passed through unchanged so the sheet's
//          parser stays the same:
//            { "success": 1, "query_summary": { "total_reviews": N,
//              "total_positive": N, "review_score_desc": "...", ... } }
//          On any failure it returns { "success": 0, "error": "..." } so the
//          sheet treats it as "no data" rather than choking on an error page.

export async function onRequest(context) {
  const reqUrl = new URL(context.request.url);
  const appid = (reqUrl.searchParams.get("appid") || "").trim();

  // This endpoint proxies Steam reviews and nothing else — only numeric app IDs.
  if (!/^\d+$/.test(appid)) {
    return json({ success: 0, error: "bad or missing appid" }, 400);
  }

  const upstream =
    "https://store.steampowered.com/appreviews/" + appid +
    "?json=1&language=all&purchase_type=all&num_per_page=0&filter=all&review_type=all";

  try {
    const res = await fetch(upstream, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
          "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "application/json",
      },
      cf: { cacheTtl: 1800, cacheEverything: true },   // 30-min edge cache per appid
    });

    const body = await res.text();

    // Steam should answer Cloudflare with JSON. If it ever returns an HTML block
    // page or an error instead, don't pass that through — return a clean failure
    // the sheet can read as "no data" instead of trying to parse HTML.
    let data = null;
    try { data = JSON.parse(body); } catch (e) { /* not JSON */ }

    if (!res.ok || !data || data.success !== 1 || !data.query_summary) {
      return json({ success: 0, error: "upstream " + res.status }, 502);
    }

    // Pass Steam's response through verbatim: the sheet reads the same
    // query_summary fields it always has (total_reviews, total_positive).
    return json(data, 200);
  } catch (err) {
    return json({ success: 0, error: String(err) }, 502);
  }
}

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=1800",
    },
  });
}
