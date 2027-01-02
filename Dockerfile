# Konvert Speed Booster: one build, two images.
#
#   --target web      the Shopify app (React Router server) on port 3000
#   --target worker   the BullMQ audit worker (no port)
#
# Both are normally built and started by docker-compose.yml. No secret is
# needed at build time and none is copied in (.dockerignore excludes .env).

FROM node:24-alpine AS base
# Prisma's engine needs OpenSSL.
RUN apk add --no-cache openssl
WORKDIR /app

# ---- All dependencies, and the production build
FROM base AS build
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY prisma ./prisma
RUN npx prisma generate
COPY . .
RUN npm run build

# ---- Production dependencies only, with the generated Prisma Client
FROM base AS production-deps
ENV NODE_ENV=production
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY prisma ./prisma
RUN npx prisma generate

# ---- What both containers share
FROM base AS runtime
ENV NODE_ENV=production
COPY --from=production-deps /app/node_modules ./node_modules
COPY package.json ./
COPY prisma ./prisma
COPY scripts ./scripts
# The worker runs from source; it shares its modules with the web app.
COPY app ./app
COPY storefront ./storefront
USER node

# ---- Audit worker. Node is started directly (not through npm), so it gets
# Docker's SIGTERM and finishes running jobs before it exits.
FROM runtime AS worker
ENV WORKER_HEARTBEAT_FILE=/tmp/konvert-worker-heartbeat
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
  CMD ["node", "app/jobs/healthcheck.js"]
CMD ["sh", "-c", "node scripts/check-env.mjs worker && exec node app/jobs/worker.js"]

# ---- Web app. Last, so it is also the default target.
FROM runtime AS web
COPY public ./public
COPY --from=build /app/build ./build
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
  CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:3000/healthz"]
CMD ["sh", "-c", "node scripts/check-env.mjs web && exec node node_modules/@react-router/serve/bin.js ./build/server/index.js"]
