#!/usr/bin/env node
// Headless Cinejoy stream resolver.
// Uses Node's native WebAssembly and webcrypto to call Cinejoy's gateway (api2.wing.st).

import { webcrypto } from "node:crypto";

const input = process.argv[2];
const debug = process.env.CINEJOY_DEBUG === "1";
const log = (...args) => {
  if (debug) console.error("[cinejoy]", ...args);
};

// undici reports network failures as "fetch failed" and hides the real reason
// (DNS, connect, TLS, proxy) in error.cause. Surface the whole chain.
function describeError(error) {
  const parts = [];
  let current = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    const text = typeof current === "string" ? current : current.message || String(current);
    const code = typeof current === "object" ? current.code : undefined;
    const label = code && !text.includes(code) ? `${code}: ${text}` : text;
    if (label && !parts.includes(label)) parts.push(label);
    current = typeof current === "object" ? current.cause : undefined;
  }
  return parts.join(" <- ") || String(error);
}

if (!input) {
  console.log(JSON.stringify({ error: "usage: cinejoy_runner.mjs <url_or_json>" }));
  process.exit(2);
}

const API_URL = "https://api2.wing.st";
const SUBS_URL = "https://subs2.wing.st";
const WASM_URL = `${API_URL}/crush.wasm`;
const BASE_URL = (() => {
  try {
    const u = new URL(input.startsWith("http") ? input : `https://${input}`);
    return /(^|\.)cinejoy\.[a-z]{2,}$/i.test(u.hostname) ? u.origin : "https://cinejoy.pk";
  } catch {
    return "https://cinejoy.pk";
  }
})();
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

let proxyDispatcher = null;
let fetchImpl = globalThis.fetch;

if (process.env.CINEJOY_PROXY && /^https?:\/\//i.test(process.env.CINEJOY_PROXY)) {
  try {
    const undici = await import("undici");
    proxyDispatcher = new undici.ProxyAgent(process.env.CINEJOY_PROXY);
    fetchImpl = undici.fetch.bind(undici);
  } catch (err) {
    console.error("[cinejoy] HTTP proxy unavailable, continuing direct:", describeError(err));
  }
}

function fetchOptions(options = {}) {
  return proxyDispatcher ? { ...options, dispatcher: proxyDispatcher } : options;
}

function parseTarget(arg) {
  const trimmed = arg.trim();
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed);
      return {
        type: obj.type || "movie",
        tmdbId: Number(obj.tmdbId || obj.id || obj.tmdb),
        season: obj.season ? Number(obj.season) : undefined,
        episode: obj.episode ? Number(obj.episode) : undefined,
      };
    } catch {}
  }

  if (/^\d+$/.test(trimmed)) {
    return { type: "movie", tmdbId: Number(trimmed) };
  }

  try {
    const url = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
    const pathname = url.pathname.replace(/\/+$/, "");
    const parts = pathname.split("/").filter(Boolean);

    if (parts.includes("movie")) {
      const idPart = parts[parts.indexOf("movie") + 1] || "";
      const tmdbId = Number(idPart.split("-")[0]);
      return { type: "movie", tmdbId };
    }

    if (parts.includes("tv") || parts.includes("series")) {
      const key = parts.includes("tv") ? "tv" : "series";
      const idx = parts.indexOf(key);
      const idPart = parts[idx + 1] || "";
      const tmdbId = Number(idPart.split("-")[0]);
      const rawS = parts[idx + 2] || url.searchParams.get("s") || url.searchParams.get("season") || "1";
      const rawE = parts[idx + 3] || url.searchParams.get("e") || url.searchParams.get("episode") || "1";
      const s = Number(String(rawS).replace(/\D+/g, "")) || 1;
      const e = Number(String(rawE).replace(/\D+/g, "")) || 1;
      return { type: "tv", tmdbId, season: s, episode: e };
    }

    const numMatch = pathname.match(/\d+/);
    if (numMatch) {
      return { type: "movie", tmdbId: Number(numMatch[0]) };
    }
  } catch (err) {
    log("URL parse error:", err.message);
  }

  throw new Error(`Cannot parse Cinejoy target from input: ${arg}`);
}

let wasmExports = null;
async function getWasm() {
  if (wasmExports) return wasmExports;
  const res = await fetchImpl(WASM_URL, fetchOptions({
    headers: { "User-Agent": UA, Referer: `${BASE_URL}/` }
  }));
  if (!res.ok) throw new Error(`WASM fetch failed HTTP ${res.status}`);
  const bytes = await res.arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  wasmExports = instance.exports;
  return wasmExports;
}

async function sealRequest(payload) {
  const wasm = await getWasm();
  const encoder = new TextEncoder();
  const inputBytes = encoder.encode(JSON.stringify(payload));
  const keyMaterial = new Uint8Array(44);
  webcrypto.getRandomValues(keyMaterial);
  const inputPtr = wasm.alloc(inputBytes.length);
  const keyPtr = wasm.alloc(keyMaterial.length);
  const outputCapacity = inputBytes.length + 512;
  const outputPtr = wasm.alloc(outputCapacity);
  try {
    new Uint8Array(wasm.memory.buffer).set(inputBytes, inputPtr);
    new Uint8Array(wasm.memory.buffer).set(keyMaterial, keyPtr);
    const sealedLength = wasm.seal_request(
      inputPtr,
      inputBytes.length,
      keyPtr,
      keyMaterial.length,
      outputPtr,
      outputCapacity
    );
    if (!Number.isInteger(sealedLength) || sealedLength < 98 || sealedLength > outputCapacity) {
      throw new Error("Cinejoy request sealing failed");
    }
    const sealed = new Uint8Array(wasm.memory.buffer).slice(outputPtr, outputPtr + sealedLength);
    return {
      responseKey: sealed.slice(0, 32),
      keyId: sealed[32],
      ephemeralPublic: sealed.slice(33, 98),
      body: sealed.slice(98),
    };
  } finally {
    wasm.dealloc(inputPtr, inputBytes.length);
    wasm.dealloc(keyPtr, keyMaterial.length);
    wasm.dealloc(outputPtr, outputCapacity);
  }
}

async function openResponse(responseBytes, request) {
  if (responseBytes.length < 28) throw new Error("Cinejoy response too short");
  const encoder = new TextEncoder();
  const additionalData = new Uint8Array([
    ...encoder.encode("lumen-gate-v2"),
    0,
    2,
    request.keyId,
    ...request.ephemeralPublic,
  ]);
  const cryptoKey = await webcrypto.subtle.importKey(
    "raw",
    request.responseKey,
    "AES-GCM",
    false,
    ["decrypt"]
  );
  const plaintext = await webcrypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: responseBytes.slice(0, 12),
      additionalData,
      tagLength: 128,
    },
    cryptoKey,
    responseBytes.slice(12)
  );
  const result = JSON.parse(new TextDecoder().decode(plaintext));
  if (!result || typeof result.status !== "number" || !("data" in result)) {
    throw new Error("Invalid Cinejoy response format");
  }
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`Cinejoy API error status HTTP ${result.status}`);
  }
  return result.data;
}

async function encryptedRequest(path, payload) {
  const request = await sealRequest({ path, payload });
  const res = await fetchImpl(`${API_URL}/g`, fetchOptions({
    method: "POST",
    headers: {
      "User-Agent": UA,
      Referer: `${BASE_URL}/`,
      Origin: BASE_URL,
      "Content-Type": "text/plain;charset=UTF-8",
    },
    body: request.body,
  }));
  const responseBytes = new Uint8Array(await res.arrayBuffer());
  if (!res.ok) throw new Error(`Cinejoy gateway HTTP ${res.status}`);
  return openResponse(responseBytes, request);
}

// Video-source subtitles come from the same gateway entry, separate from the
// HLS master: [{type:"vtt", id:"en", url, language}]. Keep the ones we can serve.
function sanitizeSubtitles(entry) {
  const captions = Array.isArray(entry?.captions) ? entry.captions : [];
  const entries = [];
  const seenUrls = new Set();
  const seenLanguages = new Set();
  for (const caption of captions) {
    if (!caption || typeof caption !== "object") continue;
    const url = typeof caption.url === "string" ? caption.url.trim() : "";
    if (!/^https?:\/\//i.test(url)) continue;
    const type = String(caption.type || "").trim().toLowerCase();
    let path = "";
    try {
      path = new URL(url).pathname.toLowerCase();
    } catch {
      continue;
    }
    if (type !== "vtt" && !path.endsWith(".vtt")) continue;
    const language = String(caption.language || caption.id || "").slice(0, 16);
    if (seenUrls.has(url) || (language && seenLanguages.has(language))) continue;
    seenUrls.add(url);
    if (language) seenLanguages.add(language);
    entries.push({
      display: String(caption.id || caption.language || "subtitle").slice(0, 80),
      language,
      url,
    });
    if (entries.length >= 80) break;
  }
  return entries;
}

// Cinejoy's subtitle index (subs2.wing.st) is separate from the gateway:
// {total, subtitles:[{language, url, ...}]}, one SRT per release. Keep the
// first entry per language, the API order is the only signal we have.
async function fetchSubtitleList(target) {
  const params = new URLSearchParams({ type: target.type === "movie" ? "movie" : "tv", tmdb: String(target.tmdbId) });
  if (target.type !== "movie") {
    params.set("season", String(target.season || 1));
    params.set("episode", String(target.episode || 1));
  }
  try {
    const res = await fetchImpl(`${SUBS_URL}/subtitles?${params}`, fetchOptions({
      headers: { "User-Agent": UA, Referer: `${BASE_URL}/`, Origin: BASE_URL, Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    }));
    if (!res.ok) {
      log(`Subtitles HTTP ${res.status}`);
      return [];
    }
    const payload = await res.json();
    const items = Array.isArray(payload?.subtitles) ? payload.subtitles : [];
    const entries = [];
    const seenUrls = new Set();
    const seenLanguages = new Set();
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const url = typeof item.url === "string" ? item.url.trim() : "";
      if (!/^https?:\/\//i.test(url)) continue;
      const language = String(item.language || "").trim().slice(0, 16);
      if (!language || seenLanguages.has(language) || seenUrls.has(url)) continue;
      seenLanguages.add(language);
      seenUrls.add(url);
      entries.push({ display: language, language, url });
      if (entries.length >= 80) break;
    }
    return entries;
  } catch (err) {
    log("Subtitles fetch error:", describeError(err));
    return [];
  }
}

async function mergeSubtitles(entry, target) {
  const entries = sanitizeSubtitles(entry);
  const seenUrls = new Set(entries.map((e) => e.url));
  const seenLanguages = new Set(entries.map((e) => e.language).filter(Boolean));
  for (const item of await fetchSubtitleList(target)) {
    if (seenUrls.has(item.url) || seenLanguages.has(item.language)) continue;
    seenUrls.add(item.url);
    seenLanguages.add(item.language);
    entries.push(item);
    if (entries.length >= 80) break;
  }
  return entries;
}

async function getServers() {
  const res = await fetchImpl(`${API_URL}/servers`, fetchOptions({
    headers: { "User-Agent": UA, Referer: `${BASE_URL}/`, Origin: BASE_URL },
  }));
  if (!res.ok) throw new Error(`Cinejoy servers HTTP ${res.status}`);
  const payload = await res.json();
  const servers = Array.isArray(payload) ? payload : payload?.servers;
  if (!Array.isArray(servers)) throw new Error("Invalid Cinejoy servers response");
  // Include every named server in the API response. Status can be stale or
  // temporarily non-ok even when its stream endpoint still returns media.
  return servers.filter((s) => s?.name);
}

async function resolve() {
  const target = parseTarget(input);
  log("Target:", target);

  const servers = await getServers();
  const with4k = servers.filter((s) => s["4k"] === true);
  const nebula = servers.filter((s) => s.name === "Nebula");
  const others = servers.filter((s) => !s["4k"] && s.name !== "Nebula");
  // Try every server returned by Cinejoy, not only the preferred HLS-capable
  // subset. Some servers return direct media URLs instead of an m3u8 playlist.
  const candidateServers = [...with4k, ...nebula, ...others];

  if (candidateServers.length === 0) {
    throw new Error("No Cinejoy server found");
  }

  const isMovie = target.type === "movie";
  const requestPath = isMovie ? "movie" : "series";
  const requestPayload = isMovie
    ? { tmdb: target.tmdbId }
    : { tmdb: target.tmdbId, season: String(target.season || 1), episode: String(target.episode || 1) };

  let lastError = null;
  const found = [];
  const diagnostics = [];
  for (const server of candidateServers) {
    const diagnostic = { server: server.name, status: "trying", entries: 0, usable: 0 };
    diagnostics.push(diagnostic);
    try {
      log("Trying server:", server.name);
      const data = await encryptedRequest(`/${server.name}/${requestPath}`, requestPayload);
      const entries = Array.isArray(data?.stream) ? data.stream : [];
      diagnostic.entries = entries.length;
      if (!entries.length) {
        diagnostic.status = "no_entries";
        log(`Server ${server.name} returned no stream entries`);
        continue;
      }

      // Preserve every usable URL returned by this server. Prefer playlist,
      // but accept direct media URLs too so non-HLS servers aren't hidden.
      for (const entry of entries) {
        const mediaUrl = String(entry?.playlist || entry?.url || entry?.file || "").trim();
        if (!/^https?:\/\//i.test(mediaUrl)) continue;

        const isHls = /\.m3u8(?:[?#].*)?$/i.test(mediaUrl);
        if (isHls) {
          const check = await fetchImpl(mediaUrl, fetchOptions({
            headers: { "User-Agent": UA, Referer: `${BASE_URL}/`, Origin: BASE_URL },
            signal: AbortSignal.timeout(3000),
          })).catch(() => null);
          // Only reject a confirmed removed playlist. A transient probe
          // timeout should not hide a stream that the player may still reach.
          if (check && [404, 410].includes(check.status)) {
            log(`Server ${server.name} playlist removed (HTTP ${check.status}), skipping entry`);
            continue;
          }
        }

        if (!found.some((item) => item.url === mediaUrl)) {
          found.push({
            url: mediaUrl,
            server: server.name,
            target,
            subtitles: sanitizeSubtitles(entry),
          });
          diagnostic.usable += 1;
          diagnostic.status = "usable";
          log("Found stream:", server.name, isHls ? "HLS" : "direct");
        }
      }
    } catch (err) {
      diagnostic.status = "error";
      diagnostic.error = String(err?.message || err).slice(0, 180);
      log(`Server ${server.name} error:`, err.message);
      lastError = err;
    }
    if (diagnostic.status === "trying") diagnostic.status = "no_usable_url";
  }

  if (found.length) {
    const primary = found[0];
    primary.headers = {
      "User-Agent": UA,
      Referer: `${BASE_URL}/`,
      Origin: BASE_URL,
    };
    primary.subtitles = await mergeSubtitles({ captions: primary.subtitles }, target);
    primary.alternatives = found.map(({ url, server }) => ({ url, server }));
    primary.serverDiagnostics = diagnostics;
    log("Returned streams:", found.map((item) => item.server).join(", "));
    return primary;
  }

  throw lastError || new Error("All Cinejoy servers failed to return a usable media URL");
}

try {
  const result = await resolve();
  console.log(JSON.stringify(result));
} catch (err) {
  if (debug && err?.stack) console.error(err.stack);
  console.log(JSON.stringify({ error: describeError(err) }));
  process.exitCode = 1;
} finally {
  if (proxyDispatcher) {
    try { await proxyDispatcher.close(); } catch {}
  }
}
process.exit(process.exitCode || 0);
