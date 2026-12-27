const CACHE_NAME = "wortnetz-v9";
const ASSETS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./src/styles.css",
  "./src/storage.js",
  "./src/matchmaker.js",
  "./src/audio.js",
  "./src/graph.js",
  "./src/app.js",
  "./data/campaign.json",
  "./data/kapitel_01.json",
  "./data/kapitel_02.json",
  "./data/kapitel_03.json",
  "./data/kapitel_04.json",
  "./data/kapitel_05.json",
  "./data/kapitel_06.json",
  "./data/kapitel_07.json",
  "./data/kapitel_08.json"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  event.respondWith(
    caches.match(event.request).then(
      (cached) =>
        cached ||
        fetch(event.request)
          .then((res) => {
            if (res.ok && event.request.url.startsWith(self.location.origin)) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)).catch(() => {});
            }
            return res;
          })
          .catch(() => cached)
    )
  );
});
