FROM node:20-bookworm-slim

WORKDIR /app

# -- Dependencies -----------------------------------------------------------
# Workspace install (lockfile lives at repo root). Copy package manifests
# for root, apps/web and packages/shared so npm can resolve workspace deps.
COPY package.json package-lock.json ./
COPY apps/web/package.json ./apps/web/package.json
COPY packages/shared/package.json ./packages/shared/package.json

# Copy the @meble/shared source up-front so `prisma generate` (postinstall)
# and the next build can resolve the workspace symlink.
COPY packages/shared ./packages/shared

# Copy Prisma schema before install so `postinstall: prisma generate` works.
COPY apps/web/prisma ./apps/web/prisma

# `npm ci` has known issues with optional native deps in some workspace setups.
# We use `npm install` here to ensure platform-specific binaries
# (Tailwind oxide, lightningcss, @prisma/engines) are present.
RUN npm install -w web

# -- App source -------------------------------------------------------------
COPY apps/web ./apps/web

ENV NODE_ENV=production

RUN npm run build -w web

EXPOSE 3000

# Sync schema before starting. Idempotent. `db push` is fine for demo/dev;
# swap for `prisma migrate deploy` once a migrations/ folder is committed.
CMD ["sh", "-c", "cd apps/web && npx prisma db push --skip-generate && cd ../.. && npm run start -w web -- -p 3000"]
