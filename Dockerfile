# ---- deps: build native modules (better-sqlite3) with compilers, if no prebuilt binary exists ----
FROM node:22-bookworm-slim AS deps
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# ---- runtime: small image, no compilers, non-root user ----
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0 CHECKPOINT_DB=/app/data/checkpoints.sqlite
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json tsconfig.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node data ./data
RUN mkdir -p data/uploads traces && chown -R node:node data traces
USER node
EXPOSE 3000
# Create tables on start when MySQL is configured, then serve the UI
CMD ["sh", "-c", "if [ -n \"$MYSQL_URL\" ]; then npm run -s db:setup; fi && npm run -s ui"]
