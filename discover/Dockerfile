# The discover shim, with @lnreader/cli baked in.
#
# Putting the CLI in the image rather than calling `npx` at runtime is
# not a packaging nicety: a search spawns one process per source, and
# npx would re-resolve the package every single time.

FROM node:22-alpine

# lnreader scrapes with plain HTTP — no browser, no chromium. The only
# thing it needs beyond Node is a CA bundle for TLS.
RUN apk add --no-cache ca-certificates tzdata

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-fund --no-audit

COPY server.mjs chapterize.mjs stamp.mjs ./

# Everything the shim owns lives under /data, which is a volume: the
# books, library.txt, the shortlist, and lnreader's own caches. Nothing
# is written inside the image.
ENV DISCOVER_HOST=0.0.0.0 \
    DISCOVER_PORT=3001 \
    DATA_DIR=/data \
    LIBRARY_FILE=/data/library.txt \
    SOURCES_FILE=/data/sources.txt \
    BOOKS_DIR=/data/books \
    LNREADER_BIN=/app/node_modules/.bin/lnreader \
    XDG_CACHE_HOME=/data/.cache \
    XDG_DATA_HOME=/data/.local/share \
    XDG_CONFIG_HOME=/data/.config \
    XDG_STATE_HOME=/data/.local/state \
    npm_config_cache=/data/.npm

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
    CMD wget -qO- http://127.0.0.1:3001/healthz || exit 1

CMD ["node", "server.mjs"]
