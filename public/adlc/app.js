(function () {
  const config = window.__ADLC_CONFIG__ || {};
  const tryNowUrl = typeof config.tryNowUrl === 'string' && config.tryNowUrl.trim()
    ? config.tryNowUrl.trim()
    : 'https://platform.archagentix.com/';
  const canonicalOrigin = typeof config.canonicalOrigin === 'string'
    ? config.canonicalOrigin.replace(/\/+$/, '')
    : '';

  document.querySelectorAll('[data-try-now]').forEach((link) => {
    link.setAttribute('href', tryNowUrl);
  });

  // config.js moves the canonical HOST, not the canonical PAGE: keep each page's
  // own path so /about/ does not collapse onto the ADLC landing url.
  if (canonicalOrigin) {
    const canonical = document.querySelector('link[rel="canonical"]');
    const declared = canonical && canonical.getAttribute('href');
    if (declared) {
      try {
        const canonicalUrl = canonicalOrigin + new URL(declared, window.location.href).pathname;
        canonical.setAttribute('href', canonicalUrl);
        const ogUrl = document.querySelector('meta[property="og:url"]');
        if (ogUrl) ogUrl.setAttribute('content', canonicalUrl);
      } catch (err) {}
    }
  }

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/adlc/sw.js', { scope: '/adlc/' }).catch(() => {});
    });
  }
})();
