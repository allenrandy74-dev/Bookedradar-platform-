# Pin the reviewed Node/Alpine release: PostgreSQL 18 is in Alpine 3.24 main.
FROM node:22.23.3-alpine3.24
# Keep the official client package and its runtime libraries in the final image.
# apk verifies repository signatures; do not use edge or untrusted packages.
RUN apk add --no-cache postgresql18-client=18.7-r0 libpq=18.7-r0 \
    && psql --version | grep -E '^psql \(PostgreSQL\) 18\.' \
    && pg_dump --version | grep -E '^pg_dump \(PostgreSQL\) 18\.' \
    && pg_restore --version | grep -E '^pg_restore \(PostgreSQL\) 18\.'
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
# Verify the pinned extension before running it. A public source-only
# build can still run the base app without the optional checkout.
ARG RENDER_SERVICE_ID
RUN if [ -e runtime-package/assemble.mjs ]; then \
      echo 'd0d25aff6b3d2695b9f0ad4fed58ec942eaf35d41b2c1649da55dfb7dd9c3a09  runtime-package/assemble.mjs' | sha256sum -c - \
      && node runtime-package/assemble.mjs; \
    elif [ -n "$RENDER_SERVICE_ID" ]; then \
      if [ -d runtime-package ]; then echo 'Checkout incomplete'; else echo 'Checkout absent'; fi; \
      echo 'Required runtime package unavailable' >&2; exit 1; \
    fi
# Current repository source is authoritative. Do not replay historical preload
# scripts during production builds; they can overwrite newer tested modules.
RUN npm run check && npm test
ENV NODE_ENV=production
EXPOSE 5050
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 CMD wget -qO- http://127.0.0.1:5050/health || exit 1
CMD ["node", "startup.mjs"]
