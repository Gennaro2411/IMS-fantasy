const CACHE_NAME = 'ims-fantasy-v5';
const STATIC_ASSETS = [
  '/',
  '/index.html',
  'https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@400;600;700;900&family=Barlow:wght@300;400;500;600&display=swap'
];

// Install — cache static assets
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

// Activate — clean up old caches
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Fetch — network first, fall back to cache
self.addEventListener('fetch', event => {
  // Only pages and files get saved. Logins and other things being sent go straight through.
  if (event.request.method !== 'GET') return;

  // Don't intercept Firebase or Google API calls
  if (event.request.url.includes('firestore.googleapis.com') ||
      event.request.url.includes('script.google.com') ||
      event.request.url.includes('firebasestorage.googleapis.com') ||
      event.request.url.includes('discord.com') ||
      event.request.url.includes('player.twitch.tv')) {
    return;
  }

  // Don't intercept audio/music files — streaming uses range requests, which
  // break if piped through the cache, and big MP3s shouldn't fill the app cache.
  if (event.request.destination === 'audio' ||
      event.request.url.endsWith('.mp3') ||
      event.request.url.includes('files.catbox.moe')) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then(response => {
        const clone = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
