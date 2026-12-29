import { type AnyPgColumn, text, timestamp, uuid } from "drizzle-orm/pg-core";

// Drizzle binds a builder to its column name. Each declaration needs a fresh builder.
export const uuidV7PrimaryKey = () =>
  uuid()
    .primaryKey()
    .$defaultFn(() => Bun.randomUUIDv7());

export const cascadeUuid = (target: () => AnyPgColumn<{ columnType: "PgUUID" }>) =>
  uuid().notNull().references(target, { onDelete: "cascade" });

export const cascadeText = (target: () => AnyPgColumn<{ columnType: "PgText" }>) =>
  text().notNull().references(target, { onDelete: "cascade" });

export const timestamptz = () => timestamp({ withTimezone: true });
export const timestampNow = () => timestamptz().notNull().defaultNow();
