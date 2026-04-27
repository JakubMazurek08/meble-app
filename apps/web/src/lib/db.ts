import { PrismaClient } from "../../prisma/generated/client";

// Reuse a single Prisma client across hot reloads in dev; create once in prod.
const globalForPrisma = globalThis as unknown as {
  __prisma?: PrismaClient;
};

export const prisma: PrismaClient =
  globalForPrisma.__prisma ??
  new PrismaClient({
    log: ["warn", "error"] as const,
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.__prisma = prisma;
}
