// Cloudflare Pages Function
// Lives at the URL path: /api/steam-tags
//
// Why this exists: Steam's community TAGS (Roguelike, Deckbuilder, Soulslike, …)
// are NOT in the appdetails API that genres/prices come from — they live only on
// the store page or via SteamSpy. SteamSpy is the clean, datacenter-friendly
// source (the same path we proved works through Cloudflare). This proxy pulls a
// game's tags from SteamSpy and returns the top few by vote count, so the sheet's
// "Fill Steam tags" can write them to column R. These power the site's "Subgenre"
// filter, which is separate from the broad Steam genres in column Q.
//
// Note on freshness: SteamSpy lags for brand-new releases, so a just-launched game
// may return no tags for a while, then fill in. Tags aren't scored — a missing tag
// only means the game isn't filterable by subgenre yet — so this degrades cleanly.
//
// Usage:   /api/steam-tags?appid=3597200
//          /api/steam-tags?appid=3597200&debug=1   <- shows SteamSpy's raw tags
//
// Returns (always HTTP 200 so Cloudflare never substitutes a 502 page):
//   success 1 -> { success:1, tags:["Roguelike","Deckbuilder",...] }  (top N by votes)
//   failure   -> { success:0, error:"...", tags:[] }

const UA = "ScoutedGames/1.0 (+https://scoutedgames.com)";
const TOP_N = 8;   // how many of the most-voted tags to keep

export async function onRequest(context) {
  const reqUrl = new URL(context.request.url);
  const appid = (reqUrl.searchParams.get("appid") || "").trim();
  const debug = reqUrl.searchParams.get("debug") === "1";

  if (!/^\d+$/.test(appid)) {
    return json({ success: 0, error: "bad or missing appid", tags: [] });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  let status = 0, body = "";
  try {
    const res = await fetch(
      "https://steamspy.com/api.php?request=appdetails&appid=" + appid,
      { signal: controller.signal, redirect: "follow", headers: { "User-Agent": UA } }
    );
    status = res.status;
    body = await res.text();
  } catch (err) {
    clearTimeout(timer);
    return json({ success: 0, error: "fetch failed: " + String(err), tags: [] });
  }
  clearTimeout(timer);

  let d = null;
  try { d = JSON.parse(body); } catch (e) { /* not JSON */ }

  // SteamSpy returns tags as an object { "Tag Name": votes, ... }, or [] when none.
  const raw = d && d.tags;
  let ranked = [];
  if (raw && !Array.isArray(raw) && typeof raw === "object") {
    ranked = Object.keys(raw)
      .sort((a, b) => (Number(raw[b]) || 0) - (Number(raw[a]) || 0));
  }
  const tags = ranked.slice(0, TOP_N);

  if (debug) {
    return json({
      debug: true,
      source: "steamspy",
      upstream_status: status,
      steamspy_name: d ? d.name : "(unparsed)",
      tag_count: ranked.length,
      top_tags: tags,
      first_200_chars: body.slice(0, 200),
    });
  }

  if (status !== 200 || !tags.length) {
    return json({ success: 0, error: "no tags (status " + status + ")", tags: [] });
  }
  return json({ success: 1, tags: tags }, 86400);   // tags change slowly: cache 24h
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
