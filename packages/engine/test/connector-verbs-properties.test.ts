import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  actionLevel,
  classifyByRules,
  describeToolName,
  nameWords,
  openEnded,
  sharedPrefix,
  sqlArgOf,
} from "../src/connectors/classify";
import { NATIVE_SERVICES } from "../src/connectors/native/services";
import { MCP_PRESETS } from "../src/connectors/presets";

test("cb969b4491: the destructive hint and migration agree across verb positions and spellings", () => {
  const sql = readFileSync(new URL("../../db/migrations/0255_destructive_hint_suggests.sql", import.meta.url), "utf8");
  const locked = new Set(sql.match(/ARRAY\[([^\]]+)\]/)?.[1]?.match(/[a-z]+/g));
  expect(locked.size).toBe(15);
  for (const verb of [...locked, "move", "archive", "senders", "unshare", "preview", "replay"]) {
    const camel = verb[0]?.toUpperCase() + verb.slice(1);
    for (const name of [
      `${verb}_invoices`,
      `bulk${camel}Invoices`,
      `task.${verb.toUpperCase()}`,
      `create-and-${verb}-message`,
    ]) {
      const result = classifyByRules({ name, destructiveHint: true }, [name]);
      expect(result?.level).toBe("approval");
      expect(result?.sensitive).toBe(locked.has(verb));
      expect(result?.reason).toBe(locked.has(verb) ? "verb_sensitive" : "destructive_hint");
    }
  }
});

test("f6122ec2a4: an open-ended call is never read-only and posting exceptions remain narrow", () => {
  const real = MCP_PRESETS.flatMap((p) => p.composio?.actions ?? []);
  expect(real.length).toBeGreaterThan(300);
  for (const slug of real) {
    expect(openEnded(slug)).toBe(false);
    for (const suffix of ["_GRAPH_QL", "_QUERY", "_PROXY", "_MUTATION", "_SQL"]) {
      expect(openEnded(slug + suffix)).toBe(true);
      expect(actionLevel(slug + suffix)).not.toBe("read");
    }
  }
  for (const slug of ["INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH", "LINKEDIN_CREATE_ARTICLE_OR_URL_SHARE"]) {
    expect(actionLevel(slug)).toBe("write");
    expect(actionLevel(`${slug}_SEND`)).toBe("sensitive");
  }
});

test("48832c83fb: app prefixes are shared only when all names contain them, without swallowing an action", () => {
  for (const [id, s] of Object.entries(NATIVE_SERVICES)) {
    const names = Object.keys(s.tools);
    const prefix = nameWords(id)[0] ?? "";
    const joined = names.map((n) => `${prefix}_${n}`);
    expect(sharedPrefix(joined)).toBe(prefix);
    expect(sharedPrefix([...joined, prefix])).toBeNull();
    expect(sharedPrefix(["get_ticket", ...joined])).toBeNull();
    expect(sharedPrefix(["list_issues", "list_tickets"])).toBeNull();
    for (const [i, n] of names.entries())
      expect(describeToolName(joined[i] ?? "", prefix)).toEqual(describeToolName(n));
  }
});

test("7509e00e5f: SQL read approval requires a known preset or a description specific to Postgres", () => {
  for (const [name, key, preset] of [
    ["execute_sql", "query", "supabase"],
    ["execute_sql", "query", "supabase-readonly"],
    ["run_sql", "sql", "neon"],
  ] as const) {
    for (const type of ["string", "number", "object", "array"]) {
      const tool = { name, inputSchema: { properties: { [key]: { type } } } };
      const expected = type === "string" ? key : null;
      expect(sqlArgOf(tool, preset)).toBe(expected);
      expect(sqlArgOf(tool)).toBeNull();
      for (const pg of ["Postgres", "PostgreSQL", "POSTGRESQL"]) {
        expect(sqlArgOf({ ...tool, description: pg })).toBe(expected);
        expect(sqlArgOf({ ...tool, description: pg }, "github")).toBeNull();
        for (const other of ["MySQL", "MariaDB", "SQL Server", "SQLite", "Oracle", "BigQuery", "DuckDB", "Snowflake"]) {
          for (const description of [`${pg} or ${other}`, `${other} and ${pg}`]) {
            expect(sqlArgOf({ ...tool, description })).toBeNull();
          }
        }
      }
    }
  }
});
