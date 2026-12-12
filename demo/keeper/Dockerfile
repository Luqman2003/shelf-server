FROM node:22-alpine
RUN apk add --no-cache ca-certificates
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-fund --no-audit
COPY content.mjs keeper.mjs ./
CMD ["node", "keeper.mjs"]
