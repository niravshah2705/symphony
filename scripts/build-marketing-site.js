#!/usr/bin/env node
'use strict';

// Builds the www.archagentix.com release tree (marketing/) from public/.
//
// The marketing hosting site serves content at the domain root: "/" is the ADLC
// landing page and "/blog/" + "/brief/" are the ADLC sections promoted out of
// "/adlc/". The app site keeps those pages under "/adlc/", so public/adlc/ stays
// the single source in git and this script rewrites the prefix for the www copy.
//
// Legacy "/adlc/**" urls are rewritten to the promoted file rather than 301'd, so an
// old inbound link resolves with 200 and the page's own canonical tag moves search
// to the new url. firebase.json's www rewrites are exactly legacyRewrites() below.
//
//   node scripts/build-marketing-site.js                 # write marketing/
//   node scripts/build-marketing-site.js --out build/www # alternate output
//   node scripts/build-marketing-site.js --check         # fail if marketing/ is stale

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CANONICAL_ORIGIN = 'https://www.archagentix.com';
const PLATFORM_ORIGIN = 'https://platform.archagentix.com';
const ADLC_DIR = 'adlc';
const COMPANY_PAGES = ['pricing', 'about', 'careers', 'newsroom', 'contact'];
// Static legal documents, generated into public/ by scripts/build-legal-pages.js.
// They are promoted like any other page so a crawler that runs no JavaScript reads
// the full policy from the www origin instead of an SPA shell.
const LEGAL_PAGE_SLUGS = ['terms', 'privacy', 'refund-policy', 'shipping-policy'];
const PUBLISHED_PAGES = [...COMPANY_PAGES, ...LEGAL_PAGE_SLUGS];
const DISCOVERY_FILES = ['robots.txt', 'llms.txt', 'llms-full.txt'];
// Search Console verifies a URL-prefix property by fetching this token file from
// the property's own host, so the app copy under public/ must be published too.
const VERIFICATION_FILES = ['googleca0fdd26d71dc36f.html'];
// Brand assets live at one path on both hosts (/brand/...), so they are promoted as a
// directory rather than riding the /adlc/ -> / rewrite: a page copied verbatim to www
// would otherwise point at a url that only exists on the platform origin.
const BRAND_DIR = 'brand';
// Self-hosted font files sit at one root path on both hosts (/fonts/fonts.css references
// them with /fonts/ urls), so they promote as a directory like brand/ — a page copied
// verbatim to www would otherwise fetch fonts that only exist on the platform origin.
const FONTS_DIR = 'fonts';
// The shared system sheets sit at the source root because the app origin serves them
// to /adlc/ and /archagentix/ from there. www has no app tree, so they must be
// promoted to the marketing root or every page's `@import url("/tokens.css")` resolves
// to a 404, which Firebase answers as text/html and the browser then refuses to apply.
const SHARED_SHEETS = ['tokens.css', 'base.css'];
const BINARY_EXT = /\.(?:png|jpe?g|ico|webp|avif|gif|woff2?|ttf|otf)$/i;
const isBinary = (rel) => BINARY_EXT.test(rel);

// GA4 web-stream id, the same shape deploy.yml enforces for the SPA runtime
// config. Empty means analytics stay off (local builds, tests, CI without the
// repo variable); a set-but-malformed id fails the build instead of shipping a
// tag Google would reject.
const GA4_MEASUREMENT_ID = /^G-[A-Z0-9]+$/;

// The static marketing pages have no SPA to load google-analytics.mjs, so the
// generator inlines the gtag bootstrap before </head>. Page views are GA4's
// automatic collection: one per marketing URL, which is the journey this exists
// to log. Consent mirrors the platform contract
// (public/js/google-analytics.mjs): the ai-fleet.analytics-consent opt-out
// denies analytics_storage, ad signals are always denied, and the page_title /
// URL carry no tenant data because these pages are public.
//
// On top of the automatic view, each document sends one custom event named after
// its own section (see pageEventName) so GA4 reports can split landing, pricing,
// blog and legal journeys by event name instead of a URL filter. The name is the
// only parameter: page_location already carries the marketing path, and adding
// query or content derived values here would put data that varies per visitor on
// the wire.
function gaSnippet(measurementId, eventName) {
  const id = String(measurementId || '').trim();
  if (!id) return '';
  if (!GA4_MEASUREMENT_ID.test(id)) {
    throw new Error('GOOGLE_ANALYTICS_MEASUREMENT_ID must be empty or a GA4 id such as G-XXXXXXXXXX, found: ' + id);
  }
  const viewEvent = eventName ? ["gtag('event', '" + eventName + "');"] : [];
  return [
    '<script>',
    "window.dataLayer = window.dataLayer || [];",
    "function gtag(){dataLayer.push(arguments);}",
    "var gaConsent = 'granted';",
    "try { if (localStorage.getItem('ai-fleet.analytics-consent') === 'disabled') gaConsent = 'denied'; } catch (e) {}",
    "gtag('consent', 'default', { analytics_storage: gaConsent, ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' });",
    "gtag('js', new Date());",
    "gtag('config', '" + id + "', { allow_google_signals: false, allow_ad_personalization_signals: false });",
    ...viewEvent,
    '</script>',
    '<script async src="https://www.googletagmanager.com/gtag/js?id=' + id + '"></script>',
    '</head>',
  ].join('\n    ');
}

// Section event for one published document: index.html is the landing page,
// pricing/index.html is view_pricing, and every blog path (the index and each post)
// collapses to view_blog, so the event-name set stays bounded by site sections rather
// than growing per post - page_location still distinguishes them in GA4. Non-page
// documents (the Search Console token, css, js) get no event. The character class is
// what makes a name safe to inline into the snippet: it is a path segment from this
// repo's own source tree, never a request value.
function pageEventName(rel) {
  if (!/(?:^|\/)index\.html$/i.test(rel)) return '';
  if (rel === 'index.html') return 'view_landing';
  const match = /^([a-z0-9-]+)\//i.exec(rel);
  return match ? 'view_' + match[1].replace(/-/g, '_') : '';
}

// Specific rewrites first; the generic path promotion last.
const REWRITES = [
  // Hash-routed legal pages live in the SPA, which the marketing root no longer serves.
  [CANONICAL_ORIGIN + '/#/', PLATFORM_ORIGIN + '/#/'],
  // A root-scoped service worker must stay limited to its precached pages, or every
  // path on the origin becomes cache-first and never expires.
  ["url.pathname.startsWith('/adlc/')", 'ASSETS.includes(url.pathname)'],
  ["'adlc-landing-v3'", "'archagentix-marketing-v2'"],
  ['/adlc/', '/'],
];

// The model-intelligence panel is a platform-origin page: it self-canonicalises to
// PLATFORM_ORIGIN/archagentix/ and is not published on www, so the nav link that the
// redesign put on every page would 404 there. Matched as an attribute rather than as a
// bare path because llms.txt already spells the absolute url, and a string replace would
// nest one origin inside the other.
const PLATFORM_LINK_ATTR = [/href="\/archagentix\/"/g, 'href="' + PLATFORM_ORIGIN + '/archagentix/"'];

function rewriteText(text) {
  var out = text.replace(PLATFORM_LINK_ATTR[0], PLATFORM_LINK_ATTR[1]);
  for (var i = 0; i < REWRITES.length; i += 1) {
    out = out.split(REWRITES[i][0]).join(REWRITES[i][1]);
  }
  return out;
}

// Every marketing file is text; test files never leave the source tree. Dot
// directories (a design run's .hallmark/ scratch lives beside several pages) are
// skipped outright: firebase ignores them on upload, so shipping them into the
// generated tree would only make marketing/ and the published site disagree.
function walkFiles(dir, prefix) {
  var rel = prefix === undefined ? '' : prefix;
  var found = [];
  var names = fs.readdirSync(path.join(dir, rel)).sort();
  for (var i = 0; i < names.length; i += 1) {
    if (names[i][0] === '.') continue;
    var child = rel ? rel + '/' + names[i] : names[i];
    if (fs.statSync(path.join(dir, child)).isDirectory()) {
      found = found.concat(walkFiles(dir, child));
    } else if (!/\.test\.m?js$/.test(names[i])) {
      found.push(child);
    }
  }
  return found;
}

// The GA head block is per-document (the section event name comes from the output
// path) and is injected before the page's single </head> - a string replace so the
// first occurrence only; the generated pages are verified to carry exactly one. An
// empty gaMeasurementId means analytics are off and no page is touched.
function copyFile(srcDir, outDir, rel, gaMeasurementId) {
  var dest = path.join(outDir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (isBinary(rel)) {
    fs.writeFileSync(dest, fs.readFileSync(path.join(srcDir, rel)));
    return;
  }
  var text = rewriteText(fs.readFileSync(path.join(srcDir, rel), 'utf8'));
  var gaHead = gaSnippet(gaMeasurementId, pageEventName(rel));
  if (gaHead && /\.html$/.test(rel)) text = text.replace('</head>', gaHead);
  fs.writeFileSync(dest, text);
}
// public/sitemap.xml documents the app tree, where the ADLC pages sit under /adlc/.
// On www those are legacy urls served by a rewrite, never canonical urls, so the
// generated copy promotes them and drops the /adlc/ entry ("/" is the landing page,
// already listed).
function buildSitemap(srcDir) {
  var xml = fs.readFileSync(path.join(srcDir, 'sitemap.xml'), 'utf8');
  var open = xml.slice(0, xml.indexOf('<urlset')) + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">';
  var entries = xml.match(/<url>[\s\S]*?<\/url>/g) || [];
  var seen = {};
  var kept = [];
  for (var i = 0; i < entries.length; i += 1) {
    var loc = entries[i].match(/<loc>([^<]+)<\/loc>/)[1];
    var pathname = new URL(loc).pathname;
    if (pathname === '/adlc' || pathname === '/adlc/') continue;
    var mapped = CANONICAL_ORIGIN + pathname.replace(/^\/adlc\//, '/');
    if (seen[mapped]) continue;
    seen[mapped] = true;
    kept.push('  ' + entries[i].replace(loc, mapped));
  }
  return open + '\n' + kept.join('\n') + '\n</urlset>\n';
}

function sitemapLocs(xml) {
  return (xml.match(/<loc>[^<]+<\/loc>/g) || []).map(function (tag) {
    return tag.slice('<loc>'.length, -'</loc>'.length);
  });
}

// Firebase Hosting only matches a trailing-slash url against a literal index.html,
// so a sitemap entry without one on disk silently serves the wrong document.
function fileForUrl(outDir, loc) {
  var pathname = new URL(loc).pathname;
  return pathname === '/'
    ? path.join(outDir, 'index.html')
    : path.join(outDir, pathname.slice(1), 'index.html');
}
// One rule per legacy /adlc/** url, derived from the source tree so a new ADLC page
// gets its own rule. A rewrite (not a redirect) answers the old url with 200 at the
// promoted content and the page's own canonical tag points search at the new url.
// Firebase needs a literal destination file - glob captures work in redirects only -
// so a catch-all rule would 404 every url under /adlc/, and a directory page needs
// both slash forms because a rewrite never gets the trailing-slash normalisation a
// real index.html file would.
function legacyRewrites(promoted) {
  var rules = [];
  for (var i = 0; i < promoted.length; i += 1) {
    var rel = promoted[i];
    if (rel === 'index.html') {
      rules.push({ source: '/adlc', destination: '/index.html' });
      rules.push({ source: '/adlc/', destination: '/index.html' });
    } else if (rel.slice(-'/index.html'.length) === '/index.html') {
      var dir = '/adlc/' + rel.slice(0, -'index.html'.length);
      rules.push({ source: dir.slice(0, -1), destination: '/' + rel });
      rules.push({ source: dir, destination: '/' + rel });
    } else {
      rules.push({ source: '/adlc/' + rel, destination: '/' + rel });
    }
  }
  return rules.sort(function (a, b) { return a.source < b.source ? -1 : 1; });
}
// Fail loudly on anything that would ship a broken www release: a leftover /adlc/
// reference (that path is now a rewrite source), a dead www hash route, or a
// sitemap url whose file is missing from the generated tree.
function validateTree(outDir, srcDir) {
  var files = walkFiles(outDir);
  var i;
  for (i = 0; i < files.length; i += 1) {
    if (isBinary(files[i])) continue;
    var text = fs.readFileSync(path.join(outDir, files[i]), 'utf8');
    if (text.indexOf('/adlc/') !== -1) {
      throw new Error(files[i] + ' still references /adlc/; www serves that path from the promoted file');
    }
    if (/\.html$/.test(files[i]) && text.indexOf(CANONICAL_ORIGIN + '/#/') !== -1) {
      throw new Error(files[i] + ' still links a www hash route; the SPA is on the platform origin');
    }
  }

  var xml = fs.readFileSync(path.join(outDir, 'sitemap.xml'), 'utf8');
  var locs = sitemapLocs(xml);
  for (i = 0; i < locs.length; i += 1) {
    if (locs[i].indexOf(CANONICAL_ORIGIN + '/') !== 0) {
      throw new Error('sitemap url off the canonical origin: ' + locs[i]);
    }
    if (!fs.existsSync(fileForUrl(outDir, locs[i]))) {
      throw new Error('sitemap url has no file in the marketing tree: ' + locs[i]);
    }
  }

  var sourceLocs = sitemapLocs(fs.readFileSync(path.join(srcDir, 'sitemap.xml'), 'utf8'))
    .filter(function (loc) {
      var pathname = new URL(loc).pathname;
      return pathname !== '/adlc' && pathname !== '/adlc/';
    });
  if (locs.length !== sourceLocs.length) {
    throw new Error('sitemap url count changed during promotion: ' + sourceLocs.length + ' -> ' + locs.length);
  }

  var landing = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
  var canonical = (landing.match(/<link rel="canonical" href="([^"]+)"/) || [])[1];
  if (canonical !== CANONICAL_ORIGIN + '/') {
    throw new Error('marketing root must self-canonicalise to ' + CANONICAL_ORIGIN + '/, found ' + canonical);
  }
  return files;
}

function buildMarketingSite(options) {
  var settings = options || {};
  var srcDir = settings.srcDir || path.join(ROOT, 'public');
  var outDir = settings.outDir || path.join(ROOT, 'marketing');
  // The deploy pipeline passes the public GA4 web-stream id through the repo
  // variable GOOGLE_ANALYTICS_MEASUREMENT_ID (same source as the SPA's
  // public/config.js). Callers may override with { gaMeasurementId }.
  var gaId = settings.gaMeasurementId !== undefined
    ? settings.gaMeasurementId
    : process.env.GOOGLE_ANALYTICS_MEASUREMENT_ID || '';
  // Validate before outDir is removed: a malformed id must fail the build without
  // leaving a deleted tree behind. The per-page snippet is built in copyFile.
  gaSnippet(gaId);
  if (!fs.existsSync(srcDir)) throw new Error('missing source directory ' + srcDir);
  if (settings.clean !== false && fs.existsSync(outDir)) fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  var adlcDir = path.join(srcDir, ADLC_DIR);
  var promoted = walkFiles(adlcDir);
  for (var i = 0; i < promoted.length; i += 1) copyFile(adlcDir, outDir, promoted[i], gaId);
  for (i = 0; i < PUBLISHED_PAGES.length; i += 1) copyFile(srcDir, outDir, PUBLISHED_PAGES[i] + '/index.html', gaId);
  for (i = 0; i < SHARED_SHEETS.length; i += 1) copyFile(srcDir, outDir, SHARED_SHEETS[i], gaId);
  for (i = 0; i < DISCOVERY_FILES.length; i += 1) copyFile(srcDir, outDir, DISCOVERY_FILES[i], gaId);
  for (i = 0; i < VERIFICATION_FILES.length; i += 1) copyFile(srcDir, outDir, VERIFICATION_FILES[i], gaId);
  var brandDir = path.join(srcDir, BRAND_DIR);
  if (fs.existsSync(brandDir)) {
    var brand = walkFiles(brandDir).map(function (rel) { return BRAND_DIR + '/' + rel; });
    for (i = 0; i < brand.length; i += 1) copyFile(srcDir, outDir, brand[i], gaId);
  }
  var fontsDir = path.join(srcDir, FONTS_DIR);
  if (fs.existsSync(fontsDir)) {
    var fonts = walkFiles(fontsDir).map(function (rel) { return FONTS_DIR + '/' + rel; });
    for (i = 0; i < fonts.length; i += 1) copyFile(srcDir, outDir, fonts[i], gaId);
  }
  fs.writeFileSync(path.join(outDir, 'sitemap.xml'), buildSitemap(srcDir));

  return {
    outDir: outDir,
    files: validateTree(outDir, srcDir),
    rewrites: legacyRewrites(promoted),
  };
}
// --check rebuilds into a scratch dir and diffs it against marketing/, so a stale
// tree fails locally without mutating the working copy.
function checkFresh(srcDir, outDir) {
  var scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'marketing-check-'));
  try {
    var built = buildMarketingSite({ srcDir: srcDir, outDir: scratch });
    var current = fs.existsSync(outDir) ? walkFiles(outDir) : [];
    var drift = [];
    var i;
    for (i = 0; i < built.files.length; i += 1) {
      var rel = built.files[i];
      if (current.indexOf(rel) === -1) {
        drift.push('missing ' + rel);
      } else if (fs.readFileSync(path.join(scratch, rel), 'utf8') !== fs.readFileSync(path.join(outDir, rel), 'utf8')) {
        drift.push('changed ' + rel);
      }
    }
    for (i = 0; i < current.length; i += 1) {
      if (built.files.indexOf(current[i]) === -1) drift.push('stale ' + current[i]);
    }
    if (drift.length) {
      throw new Error('marketing/ is out of date (' + drift.join(', ') + ') - run node scripts/build-marketing-site.js');
    }
    process.stdout.write('marketing/ is fresh (' + built.files.length + ' files)\n');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  var args = {};
  for (var i = 0; i < argv.length; i += 1) {
    var flag = argv[i];
    if (flag === '--out' || flag === '--src') {
      i += 1;
      if (!argv[i]) throw new Error('missing value for ' + flag);
      args[flag.slice(2)] = argv[i];
    } else if (flag === '--check') {
      args.check = true;
    } else {
      throw new Error('unknown argument ' + flag);
    }
  }
  return args;
}

function run(args) {
  var srcDir = args.src ? path.resolve(ROOT, args.src) : path.join(ROOT, 'public');
  var outDir = args.out ? path.resolve(ROOT, args.out) : path.join(ROOT, 'marketing');
  if (args.check) return checkFresh(srcDir, outDir);
  var built = buildMarketingSite({ srcDir: srcDir, outDir: outDir });
  process.stdout.write('built ' + built.files.length + ' files -> ' + path.relative(ROOT, built.outDir) + '\n');
  return built;
}

if (require.main === module) {
  try {
    run(parseArgs(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write('build-marketing-site: ' + error.message + '\n');
    process.exit(1);
  }
}

module.exports = {
  buildMarketingSite: buildMarketingSite,
  buildSitemap: buildSitemap,
  checkFresh: checkFresh,
  fileForUrl: fileForUrl,
  gaSnippet: gaSnippet,
  legacyRewrites: legacyRewrites,
  pageEventName: pageEventName,
  parseArgs: parseArgs,
  rewriteText: rewriteText,
  run: run,
  sitemapLocs: sitemapLocs,
  validateTree: validateTree,
  walkFiles: walkFiles,
  REWRITES: REWRITES,
  PLATFORM_LINK_ATTR: PLATFORM_LINK_ATTR,
  COMPANY_PAGES: COMPANY_PAGES,
  BRAND_DIR: BRAND_DIR,
  FONTS_DIR: FONTS_DIR,
  SHARED_SHEETS: SHARED_SHEETS,
  LEGAL_PAGE_SLUGS: LEGAL_PAGE_SLUGS,
  PUBLISHED_PAGES: PUBLISHED_PAGES,
  DISCOVERY_FILES: DISCOVERY_FILES,
  CANONICAL_ORIGIN: CANONICAL_ORIGIN,
  PLATFORM_ORIGIN: PLATFORM_ORIGIN,
};
