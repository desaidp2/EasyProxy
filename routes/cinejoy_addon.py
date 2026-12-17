"""Minimal Stremio addon exposing Cinejoy's working servers as separate streams."""
import os
import re
from urllib.parse import urlencode

from aiohttp import ClientSession, ClientTimeout, web

from config import get_extractor_proxies
from extractors.cinejoy import CinejoyExtractor
from extractors.base import ExtractorError

ADDON_ID = "community.easyproxy.cinejoy"
ADDON_VERSION = "1.0.0"
TMDB_BASE = "https://api.themoviedb.org/3"
IMDB_RE = re.compile(r"^tt\d+$")


async def _manifest(request):
    return web.json_response({
        "id": ADDON_ID,
        "version": ADDON_VERSION,
        "name": "CineJoy • EasyProxy",
        "description": "CineJoy streams, with each available server listed separately.",
        "resources": ["stream"],
        "types": ["movie", "series"],
        "idPrefixes": ["tt"],
        "catalogs": [],
        "behaviorHints": {"configurable": False, "configurationRequired": False},
    })


async def _tmdb_id(imdb_id, media_type):
    key = os.environ.get("TMDB_API_KEY", "").strip()
    if not key:
        raise web.HTTPServiceUnavailable(text="TMDB_API_KEY is not configured")
    url = f"{TMDB_BASE}/find/{imdb_id}?{urlencode({'api_key': key, 'external_source': 'imdb_id'})}"
    async with ClientSession(timeout=ClientTimeout(total=15)) as session:
        async with session.get(url) as response:
            if response.status != 200:
                raise web.HTTPBadGateway(text=f"TMDB lookup failed ({response.status})")
            data = await response.json()
    bucket = "movie_results" if media_type == "movie" else "tv_results"
    results = data.get(bucket) or []
    if not results:
        raise web.HTTPNotFound(text="No TMDB match for this IMDb ID")
    return int(results[0]["id"])


async def _stream(request):
    media_type = request.match_info["type"]
    item_id = request.match_info["id"]
    parts = item_id.split(":")
    imdb_id = parts[0]
    if not IMDB_RE.fullmatch(imdb_id):
        raise web.HTTPBadRequest(text="Expected an IMDb ID")
    season = episode = None
    if media_type == "series":
        if len(parts) != 3 or not parts[1].isdigit() or not parts[2].isdigit():
            raise web.HTTPBadRequest(text="Series IDs must be tt...:season:episode")
        season, episode = int(parts[1]), int(parts[2])
        if season < 1 or episode < 1:
            raise web.HTTPBadRequest(text="Season and episode must be positive")
    tmdb_id = await _tmdb_id(imdb_id, media_type)
    target = {"type": "tv" if media_type == "series" else "movie", "tmdbId": tmdb_id}
    if media_type == "series":
        target.update({"season": season, "episode": episode})
    extractor = CinejoyExtractor(proxies=get_extractor_proxies("cinejoy"))
    try:
        result = await extractor.extract(__import__("json").dumps(target))
    except ExtractorError as exc:
        raise web.HTTPBadGateway(text=f"CineJoy resolver failed: {exc}") from exc
    entries = result.get("alternatives") or []
    if not entries and result.get("destination_url"):
        entries = [{"url": result["destination_url"], "server": result.get("server") or "CineJoy"}]
    streams = []
    seen = set()
    for entry in entries:
        url = str(entry.get("url") or "").strip()
        server = str(entry.get("server") or "CineJoy").strip()
        if not url.startswith(("https://", "http://")) or url in seen:
            continue
        seen.add(url)
        streams.append({
            "name": f"CineJoy • {server}",
            "title": f"{server} (HLS)",
            "url": url,
            "behaviorHints": {
                "notWebReady": True,
                "proxyHeaders": {"request": result.get("headers") or {}},
            },
        })
    return web.json_response({"streams": streams})


async def _cinejoy_cors_headers(request, response):
    """Allow Stremio clients on other origins to fetch addon resources."""
    if request.path.startswith("/cinejoy/"):
        response.headers["Access-Control-Allow-Origin"] = "*"
        response.headers["Access-Control-Allow-Methods"] = "GET, OPTIONS"
        response.headers["Access-Control-Allow-Headers"] = "*"


def setup_cinejoy_addon_routes(app):
    app.on_response_prepare.append(_cinejoy_cors_headers)
    app.router.add_get("/cinejoy/manifest.json", _manifest)
    app.router.add_get("/cinejoy/stream/{type:movie|series}/{id}.json", _stream)
