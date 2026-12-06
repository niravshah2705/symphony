// Applies the saved theme before first paint so a reload never flashes the
// wrong palette. Loaded as a plain synchronous script in <head>: the CSP
// (script-src 'self') forbids inline scripts, and defer/module execution
// would paint before this runs.
(function () {
  try {
    var p = localStorage.getItem('lm:theme');
    if (['light', 'dark', 'system'].indexOf(p) === -1) p = 'system';
    var dark = p === 'dark' || (p === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  } catch (e) {}
})();
