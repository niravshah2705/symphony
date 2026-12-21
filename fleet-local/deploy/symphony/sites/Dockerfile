# Emulated Firebase Hosting targets, served in-cluster.
# Build context = monorepo root (see scripts/setup/s09b-platform.sh; run
# `node scripts/build-marketing-site.js` first so marketing/ is fresh).
FROM nginx:1.27-alpine
COPY fleet-local/deploy/symphony/sites/nginx.conf /etc/nginx/conf.d/default.conf
COPY public/ /srv/platform/
# Pipelines overwrite config.js with their public values; the local emulation
# points the Fleet view at the in-cluster fleet-bff (deploy/symphony/
# fleet-bff-ingress.yaml). Empty would render the view as "not configured".
RUN sed -i "s|window.__FLEET_BFF__ = '';|window.__FLEET_BFF__ = 'https://fleet.archagentix.com';|" /srv/platform/config.js
COPY marketing/ /srv/www/
COPY secrets/ /srv/secrets/
COPY admin/ /srv/admin/
EXPOSE 80
