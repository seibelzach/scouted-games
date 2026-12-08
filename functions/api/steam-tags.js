// Cloudflare Pages Function
// Lives at the URL path: /api/steam-tags
//
// Why this exists: Steam's community TAGS (Roguelike, Deckbuilder, Soulslike, …)
// are NOT in the appdetails API that genres/prices come from. They live on the
// store page. This proxy pulls a game's community tags and returns the top few by
// vote count, so the sheet's "Fill Steam tags" can write them to column R. These
// power the site's "Subgenre" filter, which is separate from the broad Steam
// genres in column Q.
//
// SOURCES, in order:
//   1. The Steam STORE PAGE. The page embeds every community tag with its vote
//      count in an InitAppTagModal(...) call. This is the authoritative, current
//      source and covers essentially every released game the moment it is live.
//      (Only Steam's old /appreviews endpoint was retired — the storefront works.)
//      We send age-gate cookies so mature titles don't bounce to the age check.
//   2. SteamSpy, as a fallback. Clean and datacenter-friendly, but it crawls
//      slowly and misses most brand-new releases — which is why scraping the store
//      page first dramatically raises coverage.
//
// Tags aren't scored — a missing tag only means the game isn't filterable by
// subgenre yet — so this degrades cleanly if both sources come up empty.
//
// Usage:   /api/steam-tags?appid=3597200
//          /api/steam-tags?appid=3597200&debug=1   <- shows which source + raw tags
//
// Returns (always HTTP 200 so Cloudflare never substitutes a 502 page):
//   success 1 -> { success:1, tags:["Roguelike","Deckbuilder",...], source:"store" }
//   failure   -> { success:0, error:"...", tags:[] }

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
           "(KHTML, like Gecko) Chrome/125.0 Safari/537.36 ScoutedGames/1.0";
const TOP_N = 8;   // how many of the most-voted tags to keep

// Cookies that skip the mature-content / age gate so the real store page loads.
const AGE_COOKIES = [
  "birthtime=0",
  "lastagecheckage=1-January-1970",
  "mature_content=1",
  "wants_mature_content=1",
  "Steam_Language=english",
].join("; ");

export async function onRequest(context) {
  const reqUrl = new URL(context.request.url);
  const appid = (reqUrl.searchParams.get("appid") || "").trim();
  const debug = reqUrl.searchParams.get("debug") === "1";

  if (!/^\d+$/.test(appid)) {
    return json({ success: 0, error: "bad or missing appid", tags: [] });
  }

  // ---- Source 1: Steam store page --------------------------------------------
  const store = await fromStorePage(appid);
  if (store.tags.length) {
    if (debug) return json({ debug: true, source: "store", ...store.meta, top_tags: store.tags });
    return json({ success: 1, source: "store", tags: store.tags }, 86400);
  }

  // ---- Source 2: SteamSpy fallback -------------------------------------------
  const spy = await fromSteamSpy(appid);
  if (debug) {
    return json({
      debug: true,
      source: spy.tags.length ? "steamspy" : "none",
      store: store.meta,
      steamspy: spy.meta,
      top_tags: spy.tags,
    });
  }
  if (spy.tags.length) {
    return json({ success: 1, source: "steamspy", tags: spy.tags }, 86400);
  }

  return json({
    success: 0,
    error: "no tags (store:" + store.meta.status + " spy:" + spy.meta.status + ")",
    tags: [],
  });
}

// Scrape the store page's InitAppTagModal(appid, [ {tagid,name,count,browseable}, … ])
async function fromStorePage(appid) {
  const meta = { status: 0, found_modal: false, tag_count: 0 };
  let body = "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(
      "https://store.steampowered.com/app/" + appid + "/?cc=us&l=english",
      {
        signal: controller.signal,
        redirect: "follow",
        headers: { "User-Agent": UA, "Cookie": AGE_COOKIES },
      }
    );
    meta.status = res.status;
    body = await res.text();
  } catch (err) {
    clearTimeout(timer);
    meta.status = "err:" + String(err);
    return { tags: [], meta };
  }
  clearTimeout(timer);

  // The array is flat (no nested brackets), so the first "]" closes it.
  const m = body.match(/InitAppTagModal\(\s*\d+\s*,\s*(\[[\s\S]*?\])\s*,/);
  if (!m) return { tags: [], meta };
  meta.found_modal = true;

  let arr = null;
  try { arr = JSON.parse(m[1]); } catch (e) { return { tags: [], meta }; }
  if (!Array.isArray(arr)) return { tags: [], meta };

  const ranked = arr
    .filter((t) => t && t.name && t.browseable !== false)
    .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0))
    .map((t) => String(t.name).trim());

  meta.tag_count = ranked.length;
  return { tags: ranked.slice(0, TOP_N), meta };
}

// SteamSpy returns tags as { "Tag Name": votes, ... }, or [] when none.
async function fromSteamSpy(appid) {
  const meta = { status: 0, tag_count: 0 };
  let body = "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(
      "https://steamspy.com/api.php?request=appdetails&appid=" + appid,
      { signal: controller.signal, redirect: "follow", headers: { "User-Agent": UA } }
    );
    meta.status = res.status;
    body = await res.text();
  } catch (err) {
    clearTimeout(timer);
    meta.status = "err:" + String(err);
    return { tags: [], meta };
  }
  clearTimeout(timer);

  let d = null;
  try { d = JSON.parse(body); } catch (e) { return { tags: [], meta }; }

  const raw = d && d.tags;
  let ranked = [];
  if (raw && !Array.isArray(raw) && typeof raw === "object") {
    ranked = Object.keys(raw).sort((a, b) => (Number(raw[b]) || 0) - (Number(raw[a]) || 0));
  }
  meta.tag_count = ranked.length;
  return { tags: ranked.slice(0, TOP_N), meta };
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
