# The driver service: one contract over however many manga servers.
#
# No dependencies — fetch and the HTTP server are both built into Node.
# Same shape as the club for the same reason: the less there is here,
# the less there is to go wrong on somebody's home server.

FROM node:22-alpine

RUN apk add --no-cache tzdata

WORKDIR /app
COPY contract.mjs server.mjs suwayomi.mjs komga.mjs ./

ENV DRIVERS_HOST=0.0.0.0 \
    DRIVERS_PORT=3003 \
    DATA_DIR=/data

EXPOSE 3003

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
    CMD wget -qO- http://127.0.0.1:3003/healthz || exit 1

CMD ["node", "server.mjs"]
