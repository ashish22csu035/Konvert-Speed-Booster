import { PrismaClient } from "@prisma/client";

// One shared client. In development, hot reloading re-runs this file, so the
// client is cached globally to avoid opening a new connection pool each time.
if (process.env.NODE_ENV !== "production") {
  if (!global.prismaGlobal) {
    global.prismaGlobal = new PrismaClient();
  }
}

const prisma = global.prismaGlobal ?? new PrismaClient();

export default prisma;
