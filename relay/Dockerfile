FROM node:22-alpine

WORKDIR /app
COPY relay.mjs server.mjs ./

USER node
EXPOSE 3010

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
    CMD wget -qO- http://127.0.0.1:3010/healthz || exit 1

CMD ["node", "server.mjs"]
