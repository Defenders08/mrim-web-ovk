const CACHE_NAME = 'mrim-client-v2';

// Install event — immediately take control
self.addEventListener('install', (event) => {
    self.skipWaiting();
});

// Activate event — Clean up old caches
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((cacheNames) => {
            return Promise.all(
                cacheNames.map((cache) => caches.delete(cache))
            );
        }).then(() => self.clients.claim())
    );
});

// Fetch event — Network first for HTML, JS and CSS to always have latest changes
self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);

    if (event.request.method !== 'GET' || url.protocol.startsWith('ws') || url.pathname.startsWith('/avatar/')) {
        return;
    }

    event.respondWith(
        fetch(event.request).catch(() => caches.match(event.request))
    );
});

