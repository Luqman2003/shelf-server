# The club service: logins for this server, and reading groups.
#
# No dependencies at all. SQLite is built into Node 22, so this is the
# runtime and one file — which is the point, for something whose job is
# to hold other people's data on a machine in somebody's house.

FROM node:22-alpine

RUN apk add --no-cache tzdata

WORKDIR /app
COPY server.mjs backup.mjs accounts.mjs words.mjs push.mjs ./

ENV CLUB_HOST=0.0.0.0 \
    CLUB_PORT=3002 \
    DATA_DIR=/data \
    CLUB_DB=/data/club.db

# 3005 is the login check Caddy asks. Never published, never routed to.
EXPOSE 3002 3005

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
    CMD wget -qO- http://127.0.0.1:3002/healthz || exit 1

CMD ["node", "server.mjs"]
