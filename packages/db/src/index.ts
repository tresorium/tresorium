import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { schema, type Schema } from "./schema.js";

export type Db = NodePgDatabase<Schema>;

export function createDrizzleDb(
  client: pg.Pool | pg.PoolClient | pg.Client,
): Db {
  return drizzle(client, { schema });
}

export * from "./context.js";
export * from "./migrate.js";
export * from "./schema.js";
