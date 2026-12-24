/** Shared wire types for live blocks and their approval pipeline (ADR 0113, doug-0152). */
import type {
  ContentKind,
  PersistedPipelineExecution,
  PersistedPipelineState,
  PipelineAction,
  PipelineStage,
  PipelineStepView,
  PortalType,
} from "./pipeline";

/** Who set a block's value last; `drawn`: the server picked it among that many options. */
export interface BlockChange {
  by: string;
  name: string;
  at: string;
  drawn?: number;
}

/** What a live block shows, the same for everyone in its conversation (ADR 0113). */
export interface BlockState {
  id: string;
  version: number;
  state: Record<string, unknown>;
  changes: Record<string, BlockChange>;
  /** Goes up on every change: the newest one wins. */
  rev: number;
}

/** A content block's next step (`@dougbot/ui/blocks/pipeline`): its kind, its stage and what approving it leads to. */
export type BlockPipelineContentKind = ContentKind;
export type BlockPipelineStage = PipelineStage;
export type BlockPipelineAction = PipelineAction;
export type BlockPipelineStepView = PipelineStepView;
export type BlockPipelineExecution = PersistedPipelineExecution;
export type BlockPipelinePersistedState = PersistedPipelineState;
/** The kinds of post a card in Gestão holds. */
export type BlockPipelinePostType = PortalType;

/** A client's board in Gestão the work can go to. */
export interface BlockPipelineClientOption {
  client: string;
  name: string;
  handle: string | null;
  color: string | null;
}

/** A week (a list) on a client's board. */
export interface BlockPipelineListOption {
  id: string;
  client: string;
  name: string;
  /** The name with its days when the name doesn't say them ("Semana 2 · 08 a 14 dez"). */
  label: string;
  week: { from: string; to: string } | null;
  cardCount: number;
  isCurrentWeek: boolean;
}

/** A producer that can take the work: an agent of the workspace or one of its members. */
export interface BlockPipelineAgentOption {
  id: string;
  /** Whether this producer is an AI agent or a person of the team; absent reads as `"agent"`. */
  kind?: "agent" | "person";
  name: string;
  handle: string;
  role: string;
  line: string;
  houseTemplate: string | null;
  look: { color: string; eyes: string; accessory: string } | null;
  /** A workspace member's avatar URL when `kind === "person"`. */
  avatarUrl?: string | null;
  /** Why it is the suggested producer, when it is. */
  suggestedReason?: string | null;
}

/** Another matching producer the panel offers as a one-press alternative beside the main suggestion. */
export interface BlockPipelineAlternativeAgent {
  id: string;
  kind: "agent" | "person";
  name: string;
  handle: string;
}

/** A Drive file the card can carry. */
export interface BlockPipelineFileOption {
  id: string;
  title: string;
  contentType: string | null;
  kind: string;
  preselected: boolean;
}

/** The card in Gestão the block is tied to. */
export interface BlockPipelineLinkedCard {
  id: string;
  client: string;
  title: string;
  type: BlockPipelinePostType;
  state: "todo" | "doing";
  listId: string | null;
  listName: string | null;
  produceOn: string | null;
  date: string | null;
  taskId: string | null;
  taskNumber: number | null;
  memberIds: string[];
  filesCount: number;
  itemId: string | null;
}

/** What the server suggests doing next, and who decided it (Jev, a model, or the rules when neither answered). */
export interface BlockPipelineRecommendation {
  action: BlockPipelineAction;
  agentId: string | null;
  agentName: string | null;
  agentHandle: string | null;
  client: string | null;
  clientName: string | null;
  listId: string | null;
  listName: string | null;
  cardId: string | null;
  headline: string;
  reason: string;
  ctaLabel: string;
  secondaryAction: BlockPipelineAction | null;
  secondaryLabel: string | null;
  /** Runner-up matching producers for this content (e.g. a second editor), shown as quick choices. */
  alternativeAgents?: BlockPipelineAlternativeAgent[];
  source: "jev" | "llm" | "rules";
  confidence: number;
  latencyMs: number;
}

/** What the card in Gestão will hold. */
export interface BlockPipelineCardPreview {
  title: string;
  type: BlockPipelinePostType;
  caption: string;
  descriptionPreview: string;
  slidesCount: number;
  scenesCount: number;
  hasArtNotes: boolean;
}

/** A block's next step as the server reads it now, with the choices a person has. */
export interface BlockPipelinePlan {
  artifactId: string;
  version: number;
  applicable: boolean;
  contentKind: BlockPipelineContentKind;
  stage: BlockPipelineStage;
  approved: boolean;
  approvedAt: string | null;
  approvedByName: string | null;
  portalEnabled: boolean;
  canAssignWork: boolean;
  steps: BlockPipelineStepView[];
  recommendation: BlockPipelineRecommendation;
  cardPreview: BlockPipelineCardPreview;
  linkedCard: BlockPipelineLinkedCard | null;
  options: {
    agents: BlockPipelineAgentOption[];
    clients: BlockPipelineClientOption[];
    listsByClient: Record<string, BlockPipelineListOption[]>;
    existingCards: BlockPipelineLinkedCard[];
    attachableFiles: BlockPipelineFileOption[];
  };
  persisted: BlockPipelinePersistedState | null;
}

/** Asking for a block's plan: its version, and `refresh` to decide again instead of reading the last decision. */
export interface BlockPipelinePlanInput {
  version?: number;
  refresh?: boolean;
}

/** A person's approval of a block's work, from one of its buttons. `clientRequestId` keeps a double press single. */
export interface BlockPipelineApproveInput {
  version: number;
  clientRequestId: string;
  label?: string | null;
  say?: string | null;
  buttonKey?: string | null;
}

export interface BlockPipelineApproveResult {
  ok: true;
  block: BlockState;
  plan: BlockPipelinePlan;
}

/** The next step a person confirmed. `clientRequestId` keeps a double press from doing it twice. */
export interface BlockPipelineExecuteInput {
  version: number;
  clientRequestId: string;
  action: BlockPipelineAction;
  agentId?: string | null;
  client?: string | null;
  listId?: string | null;
  newListName?: string | null;
  newListWeek?: { from: string; to: string } | null;
  cardId?: string | null;
  title?: string | null;
  caption?: string | null;
  produceOn?: string | null;
  postDate?: string | null;
  note?: string | null;
  artifactIds?: string[];
  sendToClient?: boolean;
}

export interface BlockPipelineExecuteResult {
  ok: true;
  /** The same request came before: nothing was done again. */
  deduplicated: boolean;
  execution: BlockPipelineExecution;
  block: BlockState;
  plan: BlockPipelinePlan;
}
