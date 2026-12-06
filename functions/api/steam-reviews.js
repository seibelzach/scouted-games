// Cloudflare Pages Function
// Lives at the URL path: /api/steam-reviews
//
// Why this exists: Steam's review endpoint (store.steampowered.com/appreviews)
// refuses Google Apps Script's shared IP (403), so the sheet fetches through this
// proxy, which runs on Cloudflare's IP (which Steam answers). But Steam also
// redirects a *sessionless* request to its homepage (HTTP 200 + store HTML, not
// review JSON) as anti-bot. So this does a two-step handshake: it first loads the
// game's store page to receive Steam's session cookies (browserid/sessionid),
// then calls the reviews endpoint carrying those cookies, which returns real JSON.
// Same proxy pattern as giveaways + games; the Apps Script calls this, not Steam.
//
// Usage:   /api/steam-reviews?appid=3597200
//          /api/steam-reviews?appid=3597200&debug=1   <- shows the handshake + result
//
// Returns (always HTTP 200 so Cloudflare never substitutes its own 502 page and
// the sheet can always read the body):
//   success 1 -> Steam's appreviews object { success:1, query_summary:{...} }
//   failure   -> { success:0, error:"..." }  (sheet treats as "no data")

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
           "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// Age-gate cookies so no mature-content interstitial can get in the way.
const AGE_COOKIES = "birthtime=568022401; lastagecheckage=1-January-1988; " +
                    "mature_content=1; wants_mature_content=1; Steam_Language=english";

export async function onRequest(context) {
  const reqUrl = new URL(context.request.url);
  const appid = (reqUrl.searchParams.get("appid") || "").trim();
  const debug = reqUrl.searchParams.get("debug") === "1";

  if (!/^\d+$/.test(appid)) {
    return json({ success: 0, error: "bad or missing appid" });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    // --- Step 1: seed a session by loading the game's store page -------------
    // Steam sets browserid/sessionid/steamCountry here; without them it bounces
    // the reviews request to the homepage.
    let sessionCookie = "";
    try {
      const seed = await fetch("https://store.steampowered.com/app/" + appid + "/", {
        signal: controller.signal,
        redirect: "follow",
        headers: {
          "User-Agent": UA,
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Cookie": AGE_COOKIES,
        },
      });
      // Collect any Set-Cookie values Steam handed back and keep the session ones.
      const got = (typeof seed.headers.getSetCookie === "function")
        ? seed.headers.getSetCookie() : [];
      const want = ["browserid", "sessionid", "steamCountry"];
      const pairs = [];
      got.forEach(function (sc) {
        const nv = sc.split(";")[0];
        const name = nv.split("=")[0].trim();
        if (want.indexOf(name) !== -1) pairs.push(nv.trim());
      });
      sessionCookie = pairs.join("; ");
    } catch (e) { /* seed failed; we'll still try the review call below */ }

    const cookie = (sessionCookie ? sessionCookie + "; " : "") + AGE_COOKIES;

    // --- Step 2: the reviews call, now carrying the session ------------------
    const upstream =
      "https://store.steampowered.com/appreviews/" + appid +
      "?json=1&language=all&purchase_type=all&num_per_page=0&filter=all&review_type=all";

    const res = await fetch(upstream, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent": UA,
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": "https://store.steampowered.com/app/" + appid + "/",
        "Cookie": cookie,
        "X-Requested-With": "XMLHttpRequest",
      },
    });
    const status = res.status;
    const finalUrl = res.url || "";
    const redirected = !!res.redirected;
    const body = await res.text();
    clearTimeout(timer);

    if (debug) {
      return json({
        debug: true,
        got_session: !!sessionCookie,
        session_cookie_names: sessionCookie ? sessionCookie.replace(/=[^;]*/g, "") : "(none)",
        upstream_status: status,
        redirected: redirected,
        final_url: finalUrl,
        looks_json: /^\s*\{/.test(body),
        first_200_chars: body.slice(0, 200),
      });
    }

    let data = null;
    try { data = JSON.parse(body); } catch (e) { /* not JSON */ }

    if (status !== 200 || !data || data.success !== 1 || !data.query_summary) {
      return json({ success: 0, error: "upstream " + status });
    }
    return json(data, 1800);   // cache good answers at the edge for 30 min
  } catch (err) {
    clearTimeout(timer);
    return json({ success: 0, error: "fetch failed: " + String(err) });
  }
}

// Always HTTP 200. cacheSeconds > 0 sets a cache window (only for good answers);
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
