# js-analytics

## Overview

Community of 46 nodes

- **Size**: 46 nodes
- **Cohesion**: 0.3591
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| focusableControls | Function | /Users/niravshah/git/symphony/public/js/cookie-preferences.js | 12-14 |
| initCookiePreferences | Function | /Users/niravshah/git/symphony/public/js/cookie-preferences.js | 16-117 |
| clearError | Function | /Users/niravshah/git/symphony/public/js/cookie-preferences.js | 32-35 |
| restoreFocus | Function | /Users/niravshah/git/symphony/public/js/cookie-preferences.js | 36-40 |
| close | Function | /Users/niravshah/git/symphony/public/js/cookie-preferences.js | 41-47 |
| normalizeGa4MeasurementId | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 35-39 |
| normalizeAnalyticsConsent | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 41-43 |
| resolveStorage | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 45-52 |
| getAnalyticsConsent | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 57-64 |
| gaCookieNames | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 66-77 |
| cookieDomains | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 79-91 |
| expireGoogleAnalyticsCookies | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 93-114 |
| setAnalyticsConsent | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 116-147 |
| normalizeGa4UserId | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 153-165 |
| normalizeTopLevelRoute | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 167-175 |
| sanitizedPageTitle | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 177-184 |
| sanitizedPageLocation | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 186-194 |
| stateFor | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 196-212 |
| ensureGtag | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 214-223 |
| gtag | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 217-219 |
| hasGtagScript | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 225-229 |
| loadGtagScript | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 231-248 |
| createGoogleAnalytics | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 254-372 |
| routeConfig | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 278-292 |
| initialize | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 294-307 |
| trackPageView | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 309-365 |
| trackGoogleAnalyticsPageView | Function | /Users/niravshah/git/symphony/public/js/google-analytics.mjs | 376-379 |
| memoryStorage | Function | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 17-24 |
| fakeBrowser | Function | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 26-50 |
| callsOf | Function | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 52-56 |
| test:accepts only normalized GA4 measurement IDs@L58 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 58-64 |
| test:normalizes the two persisted analytics choices and defaults invalid data to enabled@L66 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 66-83 |
| test:accepts only bounded opaque GA4 user IDs@L85 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 85-102 |
| test:blank or invalid configuration is a network-free no-op@L104 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 104-115 |
| test:a persisted opt-out suppresses all GA initialization side effects@L117 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 117-128 |
| test:queues gtag calls as Arguments objects@L130 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 130-140 |
| test:loads gtag once and configures privacy-safe manual page views@L142 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 142-190 |
| test:strips invite tokens, IDs, hash parameters, and UI titles from page-view data@L192 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 192-221 |
| test:sets user_id after login and clears invalid identity or logout without leaking it into events@L223 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 223-263 |
| test:same-route auth expiry clears target config without sending another page view@L265 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 265-281 |
| test:persisted revocation updates a loaded tag, clears GA cookies, and suppresses future views@L283 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 283-319 |
| test@L313 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 313-313 |
| test:a failed preference write does not revoke loaded consent or clear cookies@L321 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 321-340 |
| test:deduplicates shell rerenders but tracks a route when it is revisited@L342 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 342-361 |
| test:normalizes only the top-level hash route@L363 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 363-375 |
| test:the analytics allowlist covers every application route and nothing else@L377 | Test | /Users/niravshah/git/symphony/public/js/google-analytics.test.mjs | 377-387 |

## Execution Flows

- **render** (criticality: 0.74, depth: 6)

## Dependencies

### Outgoing

- `equal` (67 edge(s))
- `deepEqual` (14 edge(s))
- `map` (9 edge(s))
- `includes` (7 edge(s))
- `querySelector` (6 edge(s))
- `addEventListener` (6 edge(s))
- `focus` (6 edge(s))
- `preventDefault` (5 edge(s))
- `trim` (5 edge(s))
- `split` (5 edge(s))
- `push` (5 edge(s))
- `stringify` (5 edge(s))
- `filter` (4 edge(s))
- `test` (4 edge(s))
- `get` (4 edge(s))

### Incoming

- `equal` (67 edge(s))
- `/Users/niravshah/git/symphony/public/js/google-analytics.mjs` (22 edge(s))
- `/Users/niravshah/git/symphony/public/js/google-analytics.test.mjs` (18 edge(s))
- `deepEqual` (14 edge(s))
- `includes` (7 edge(s))
- `/Users/niravshah/git/symphony/public/js/cookie-preferences.js` (5 edge(s))
- `map` (5 edge(s))
- `stringify` (5 edge(s))
- `ok` (4 edge(s))
- `defineProperty` (2 edge(s))
- `push` (2 edge(s))
- `repeat` (2 edge(s))
- `every` (2 edge(s))
- `some` (2 edge(s))
- `/Users/niravshah/git/symphony/public/js/app.js` (1 edge(s))
