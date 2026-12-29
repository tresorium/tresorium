/* Tresorium Online-Only PWA Service Worker
 * Strict security contract:
 * - Cache ONLY an explicit allowlist of neutral static shell files & hashed JS/CSS assets
 *   inside a build-versioned cache that rotates cleanly on every deployment.
 * - NEVER cache /api/*, /auth/*, /health*, /export*, non-GET requests, cross-origin requests,
 *   Authorization-bearing requests, attachments, Set-Cookie, private, or dynamic no-store responses.
 * - ZERO offline write queue, ZERO Background Sync, ZERO IndexedDB, ZERO financial data persistence.
 */

const RAW_CACHE_VERSION = "__TRESORIUM_CACHE_VERSION__";
const CACHE_VERSION = /^[a-f0-9]{8,32}$/.test(RAW_CACHE_VERSION)
  ? RAW_CACHE_VERSION
  : "dev-v1";
const SHELL_CACHE_PREFIX = "tresorium-shell-";
const SHELL_CACHE = `${SHELL_CACHE_PREFIX}${CACHE_VERSION}`;

const EXPLICIT_SHELL_PATHS = new Set([
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
]);

const REVALIDATED_STATIC_PATHS = new Set([
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
]);

const STATIC_ASSET_PATHS = [
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
];

const IMMUTABLE_ASSET_RE =
  /^(?:\/assets\/[a-zA-Z0-9._-]+\.(?:js|css|woff2|webp|png)|\/brand\/treso\/[a-z0-9-]+\.(?:webp|png))$/;

const RAW_PRECACHE_MANIFEST = "__TRESORIUM_PRECACHE_MANIFEST__";
const PRECACHE_MANIFEST = Array.isArray(RAW_PRECACHE_MANIFEST)
  ? RAW_PRECACHE_MANIFEST.filter(
      (p) => typeof p === "string" && IMMUTABLE_ASSET_RE.test(p),
    )
  : null;

const BYPASS_EXACT_PATHS = new Set([
  "/api",
  "/auth",
  "/health",
  "/healthz",
  "/readyz",
  "/export",
  "/sw.js",
]);

const BYPASS_PREFIXES = [
  "/api/",
  "/auth/",
  "/health/",
  "/healthz",
  "/readyz",
  "/export",
];

function isBypassedPath(pathname) {
  const normalized = pathname.toLowerCase();
  if (BYPASS_EXACT_PATHS.has(normalized)) return true;
  for (const prefix of BYPASS_PREFIXES) {
    if (normalized.startsWith(prefix)) return true;
  }
  return false;
}

function isAllowedCachePath(pathname) {
  return EXPLICIT_SHELL_PATHS.has(pathname) || IMMUTABLE_ASSET_RE.test(pathname);
}

function hasExpectedContentType(pathname, response) {
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (pathname === "/" || pathname === "/index.html") {
    return contentType.includes("text/html");
  }
  if (pathname === "/manifest.webmanifest") {
    return (
      contentType.includes("application/manifest+json") ||
      contentType.includes("application/json")
    );
  }
  if (pathname === "/icon-192.png" || pathname === "/icon-512.png") {
    return contentType.includes("image/png");
  }
  if (pathname.endsWith(".js")) {
    return (
      contentType.includes("javascript") || contentType.includes("ecmascript")
    );
  }
  if (pathname.endsWith(".css")) {
    return contentType.includes("text/css");
  }
  if (pathname.endsWith(".woff2")) {
    return (
      contentType.includes("font/woff2") ||
      contentType.includes("application/font-woff2") ||
      contentType.includes("application/octet-stream")
    );
  }
  if (pathname.endsWith(".webp")) {
    return contentType.includes("image/webp");
  }
  if (pathname.endsWith(".png")) {
    return contentType.includes("image/png");
  }
  return false;
}

function isCacheableResponse(response, pathname, options) {
  const allowNoStoreShell = Boolean(options && options.allowNoStoreShell);
  if (!response || response.status !== 200 || response.type !== "basic") {
    return false;
  }
  if (response.headers.has("set-cookie")) {
    return false;
  }
  const disposition = (
    response.headers.get("content-disposition") || ""
  ).toLowerCase();
  if (disposition.includes("attachment")) {
    return false;
  }
  const cacheControl = (
    response.headers.get("cache-control") || ""
  ).toLowerCase();
  if (cacheControl.includes("private")) {
    return false;
  }
  if (!allowNoStoreShell && cacheControl.includes("no-store")) {
    return false;
  }
  return hasExpectedContentType(pathname, response);
}

function extractShellAssetsFromHtml(html) {
  const assets = new Set();
  const attrRe = /(?:src|href)="(\/assets\/[a-zA-Z0-9._-]+\.(?:js|css))"/g;
  let match = attrRe.exec(html);
  while (match !== null) {
    if (match[1] && IMMUTABLE_ASSET_RE.test(match[1])) {
      assets.add(match[1]);
    }
    match = attrRe.exec(html);
  }
  return [...assets];
}

async function pruneUnexpectedCaches() {
  const cacheNames = await caches.keys();
  await Promise.all(
    cacheNames.map(async (name) => {
      if (name !== SHELL_CACHE) {
        await caches.delete(name);
        return;
      }
      const cache = await caches.open(name);
      let activeShellAssets = PRECACHE_MANIFEST
        ? new Set(PRECACHE_MANIFEST)
        : null;
      if (activeShellAssets === null) {
        const cachedIndex = await cache.match("/index.html");
        if (cachedIndex) {
          try {
            const html = await cachedIndex.clone().text();
            activeShellAssets = new Set(extractShellAssetsFromHtml(html));
          } catch {
            activeShellAssets = null;
          }
        }
      }
      const requests = await cache.keys();
      await Promise.all(
        requests.map(async (req) => {
          const url = new URL(req.url);
          const isExplicitShell = EXPLICIT_SHELL_PATHS.has(url.pathname);
          const isActiveAsset =
            IMMUTABLE_ASSET_RE.test(url.pathname) &&
            (activeShellAssets === null || activeShellAssets.has(url.pathname));
          if (
            url.origin !== self.location.origin ||
            url.search !== "" ||
            (!isExplicitShell && !isActiveAsset)
          ) {
            await cache.delete(req);
          }
        }),
      );
    }),
  );
}

async function precacheNeutralShell() {
  const cache = await caches.open(SHELL_CACHE);

  // Fetch neutral shell anonymously (credentials: "omit") so zero cookies/auth are ever sent.
  const indexRes = await fetch(
    new Request("/index.html", { credentials: "omit", cache: "no-store" }),
  );
  let assetPaths = PRECACHE_MANIFEST ? [...PRECACHE_MANIFEST] : [];
  if (
    isCacheableResponse(indexRes, "/index.html", { allowNoStoreShell: true })
  ) {
    if (!PRECACHE_MANIFEST) {
      const html = await indexRes.clone().text();
      assetPaths = extractShellAssetsFromHtml(html);
    }
    await cache.put("/index.html", indexRes.clone());
    await cache.put("/", indexRes);
  }

  const staticTargets = [...STATIC_ASSET_PATHS, ...assetPaths];
  await Promise.all(
    staticTargets.map(async (assetPath) => {
      try {
        const res = await fetch(
          new Request(assetPath, { credentials: "omit", cache: "no-cache" }),
        );
        if (isCacheableResponse(res, assetPath, { allowNoStoreShell: false })) {
          await cache.put(assetPath, res);
        }
      } catch {
        // Skip failed optional asset during install; never fail into partial financial state
      }
    }),
  );
}

function buildMinimalOfflineResponse() {
  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="UTF-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    "<title>Tresorium — Offline</title>",
    "</head>",
    "<body>",
    '<main data-testid="offline-shell">',
    "<h1>You are offline</h1>",
    "<p>Financial data stays hidden offline. Reconnect to continue.</p>",
    "</main>",
    "</body>",
    "</html>",
  ].join("");
  return new Response(html, {
    status: 503,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    },
  });
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    precacheNeutralShell().then(() => {
      return self.skipWaiting();
    }),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    pruneUnexpectedCaches().then(() => {
      return self.clients.claim();
    }),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (data && data.type === "TRESORIUM_CLEAR_SESSION") {
    event.waitUntil(
      pruneUnexpectedCaches().then(() => {
        if (event.ports && event.ports[0]) {
          event.ports[0].postMessage({ ok: true });
        }
      }),
    );
  }
});

self.addEventListener("fetch", (event) => {
  const request = event.request;

  // Strictly bypass non-GET methods (POST, PUT, PATCH, DELETE, etc.)
  if (request.method !== "GET") {
    return;
  }

  // Strictly bypass requests with Authorization headers
  if (request.headers.has("authorization")) {
    return;
  }

  const url = new URL(request.url);

  // Strictly bypass cross-origin requests
  if (url.origin !== self.location.origin) {
    return;
  }

  // Strictly bypass API, auth, health, export, and SW script endpoints
  if (isBypassedPath(url.pathname)) {
    return;
  }

  // Navigation requests: network-first, NEVER cache runtime HTML responses;
  // offline fallback serves ONLY the precached anonymous neutral shell.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(SHELL_CACHE);
        const shell =
          (await cache.match("/index.html")) || (await cache.match("/"));
        return shell || buildMinimalOfflineResponse();
      }),
    );
    return;
  }

  // Non-navigation fetches for non-allowlisted paths or query strings: bypass completely
  if (url.search !== "" || !isAllowedCachePath(url.pathname)) {
    return;
  }

  // Direct non-navigate fetches to "/" or "/index.html": network-first, never cache runtime response
  if (url.pathname === "/" || url.pathname === "/index.html") {
    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(SHELL_CACHE);
        const shell =
          (await cache.match("/index.html")) || (await cache.match("/"));
        return shell || buildMinimalOfflineResponse();
      }),
    );
    return;
  }

  // Manifest and PWA icons: stale-while-revalidate (credentials: "omit") so updates propagate cleanly
  if (REVALIDATED_STATIC_PATHS.has(url.pathname)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        const cached = await cache.match(url.pathname);
        const networkUpdate = fetch(
          new Request(url.pathname, {
            credentials: "omit",
            cache: "no-cache",
          }),
        )
          .then(async (response) => {
            if (
              isCacheableResponse(response, url.pathname, {
                allowNoStoreShell: false,
              })
            ) {
              await cache.put(url.pathname, response.clone());
            }
            return response;
          })
          .catch(() => null);

        if (cached) {
          event.waitUntil(networkUpdate);
          return cached;
        }
        const fresh = await networkUpdate;
        return fresh || Response.error();
      })(),
    );
    return;
  }

  // Immutable content-hashed Vite JS/CSS bundles in the build-versioned SHELL_CACHE
  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      const cached = await cache.match(url.pathname);
      if (cached) {
        return cached;
      }
      const response = await fetch(
        new Request(url.pathname, { credentials: "omit" }),
      );
      if (
        isCacheableResponse(response, url.pathname, {
          allowNoStoreShell: false,
        })
      ) {
        await cache.put(url.pathname, response.clone());
      }
      return response;
    })(),
  );
});
