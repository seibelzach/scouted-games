// Cloudflare Pages Function
// Lives at the URL path: /api/steam-reviews
//
// Why this exists: on 2026-10-22 Valve RETIRED the old public review endpoint
// (store.steampowered.com/appreviews) — which is what actually broke the sheet's
// review pull (homepage redirects / access-denied were the old door being bricked
// up). Reviews moved to an official Web API method, GetAppReviews, on
// api.steampowered.com. It needs no key and returns the review counts directly.
// This proxy calls that new method from Cloudflare (cleaner IP + edge cache to
// stay under the keyless rate limit) and normalizes the result into the SAME
// shape the sheet already parses, so the Apps Script (steamReview_) is unchanged:
// it still reads query_summary.total_reviews and query_summary.total_positive.
//
// Docs: https://partner.steamgames.com/doc/webapi/IUserReviewsService
//
// Usage:   /api/steam-reviews?appid=3597200
//          /api/steam-reviews?appid=3597200&debug=1   <- shows the raw response
//
// Returns (always HTTP 200 so Cloudflare never substitutes a 502 page):
//   success 1 -> { success:1, query_summary:{ total_reviews, total_positive,
//                  total_negative, review_score_desc } }
//   failure   -> { success:0, error:"..." }   (sheet treats as "no data")

const UA = "ScoutedGames/1.0 (+https://scoutedgames.com)";

export async function onRequest(context) {
  const reqUrl = new URL(context.request.url);
  const appid = (reqUrl.searchParams.get("appid") || "").trim();
  const debug = reqUrl.searchParams.get("debug") === "1";

  if (!/^\d+$/.test(appid)) {
    return json({ success: 0, error: "bad or missing appid" });
  }

  // GetAppReviews takes its args in an input_json blob. We only need the app-wide
  // counts, so a minimal query with num_per_page:0 (no review bodies) is enough.
  // total_reviews/positive/negative are the app-wide totals; we don't request the
  // review_score field (it has first-page/review_type gating) because we compute
  // the percentage ourselves from positive / total.
  const input = { appid: Number(appid), num_per_page: 0, language: "all", purchase_type: "all" };
  const upstream =
    "https://api.steampowered.com/IUserReviewsService/GetAppReviews/v1/?input_json=" +
    encodeURIComponent(JSON.stringify(input));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  let status = 0, body = "";
  try {
    const res = await fetch(upstream, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "User-Agent": UA, "Accept": "application/json" },
    });
    status = res.status;
    body = await res.text();
  } catch (err) {
    clearTimeout(timer);
    return json({ success: 0, error: "fetch failed: " + String(err) });
  }
  clearTimeout(timer);

  let data = null;
  try { data = JSON.parse(body); } catch (e) { /* not JSON */ }

  // The WebAPI may wrap the payload in { "response": {...} }, or return it at the
  // top level like the old storefront endpoint. Handle both.
  const qs = data &&
    (data.query_summary ||
     (data.response && data.response.query_summary) ||
     null);

  if (debug) {
    return json({
      debug: true,
      source: "IUserReviewsService/GetAppReviews",
      upstream_status: status,
      looks_json: /^\s*\{/.test(body),
      found_query_summary: !!qs,
      total_reviews: qs ? qs.total_reviews : null,
      total_positive: qs ? qs.total_positive : null,
      total_negative: qs ? qs.total_negative : null,
      first_300_chars: body.slice(0, 300),
    });
  }

  const tot = qs ? Number(qs.total_reviews) : NaN;
  const pos = qs ? Number(qs.total_positive) : NaN;
  if (status !== 200 || !isFinite(tot) || !isFinite(pos) || tot <= 0) {
    return json({ success: 0, error: "no counts (status " + status + ")" });
  }

  // Normalize to the shape the sheet already reads.
  return json({
    success: 1,
    query_summary: {
      total_reviews: tot,
      total_positive: pos,
      total_negative: qs && isFinite(Number(qs.total_negative)) ? Number(qs.total_negative) : (tot - pos),
      review_score_desc: (qs && qs.review_score_desc) || "via GetAppReviews",
    },
  }, 1800);   // cache good answers at the edge for 30 min
}

// Always HTTP 200. cacheSeconds > 0 sets a cache window (good answers only);
// omit it for errors and debug so they're never cached.
function json(data, cacheSeconds) {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": cacheSeconds ? "public, max-age=" + cacheSeconds : "no-store",
    },
  });
}
