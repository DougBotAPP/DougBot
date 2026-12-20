import {
  bigint,
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { agents } from "./agents";
import { missions } from "./missions";
import { organizationMembers } from "./tenancy";
import { issueProjects } from "./work";

/** Personal planning order only. No entry grants machine or repository access (ADR doug-0215). */
export const cookingQueue = pgTable(
  "cooking_queue",
  {
    orgId: uuid().notNull(),
    userId: text().notNull(),
    missionId: uuid()
      .notNull()
      .references(() => missions.id, { onDelete: "cascade" }),
    projectId: uuid()
      .notNull()
      .references(() => issueProjects.id, { onDelete: "cascade" }),
    autoCrew: boolean().notNull().default(false),
    // NULL identifies pre-v6 consent (three attempts, no automatic model routing).
    crewSettings:
      jsonb().$type<
        {
          specialty: "frontend" | "backend" | "qa" | "tests" | "review" | "risks";
          jev?: "model" | "effort" | "both";
          direction?: string;
          delivery?: "code" | "advice";
          model?: string;
          effort?: "low" | "medium" | "high";
        }[]
      >(),
    crew: jsonb().$type<string[]>().notNull().default([]),
    consulted: jsonb().$type<string[]>().notNull().default([]),
    manualPosition: bigint({ mode: "bigint" }),
    position: bigint({ mode: "bigint" }).generatedAlwaysAsIdentity(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.userId, t.missionId] }),
    foreignKey({
      name: "cooking_member_fk",
      columns: [t.orgId, t.userId],
      foreignColumns: [organizationMembers.orgId, organizationMembers.userId],
    }).onDelete("cascade"),
    index().on(t.missionId),
    index().on(t.projectId),
  ],
);

/** Personal project assignments. These narrow the queue, never confer device or channel access. */
export const cookingPolicies = pgTable(
  "cooking_policies",
  {
    orgId: uuid().notNull(),
    userId: text().notNull(),
    projectId: uuid()
      .notNull()
      .references(() => issueProjects.id, { onDelete: "cascade" }),
    agentIds: jsonb().$type<string[]>().notNull(),
    groupIds: jsonb().$type<string[]>().notNull(),
    order: text().$type<"manual" | "fifo">().notNull(),
    concurrency: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.userId, t.projectId] }),
    foreignKey({
      name: "cooking_policy_member_fk",
      columns: [t.orgId, t.userId],
      foreignColumns: [organizationMembers.orgId, organizationMembers.userId],
    }).onDelete("cascade"),
    index().on(t.projectId),
  ],
);

type BoardCard = {
  id: string;
  title: string;
  notes: string;
  kind: "bug" | "feature" | "milestone" | "note";
  stage: "ideas" | "planned" | "doing" | "done";
  missionId?: string;
};

/** Private, optimistic revision. No notes are copied into the agent's context or task timeline. */
export const cookingBoards = pgTable(
  "cooking_boards",
  {
    orgId: uuid().notNull(),
    userId: text().notNull(),
    projectId: uuid()
      .notNull()
      .references(() => issueProjects.id, { onDelete: "cascade" }),
    revision: integer().notNull(),
    cards: jsonb().$type<BoardCard[]>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.userId, t.projectId] }),
    foreignKey({
      name: "cooking_board_member_fk",
      columns: [t.orgId, t.userId],
      foreignColumns: [organizationMembers.orgId, organizationMembers.userId],
    }).onDelete("cascade"),
    index().on(t.projectId),
  ],
);

export const cookingAgentLimits = pgTable(
  "cooking_agent_limits",
  {
    orgId: uuid().notNull(),
    userId: text().notNull(),
    agentId: uuid()
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    maxProjects: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.userId, t.agentId] }),
    foreignKey({
      name: "cooking_limit_member_fk",
      columns: [t.orgId, t.userId],
      foreignColumns: [organizationMembers.orgId, organizationMembers.userId],
    }).onDelete("cascade"),
    index().on(t.agentId),
  ],
);

export const cookingFolders = pgTable(
  "cooking_folders",
  {
    orgId: uuid().notNull(),
    userId: text().notNull(),
    projectId: uuid()
      .notNull()
      .references(() => issueProjects.id, { onDelete: "cascade" }),
    folderId: text().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.userId, t.projectId] }),
    foreignKey({
      name: "cooking_folder_member_fk",
      columns: [t.orgId, t.userId],
      foreignColumns: [organizationMembers.orgId, organizationMembers.userId],
    }).onDelete("cascade"),
    index().on(t.projectId),
  ],
);
