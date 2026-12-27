/** One versioned production, private until its rendered cut enters team review. */
export type StudioAspect = "16:9" | "9:16" | "1:1";
export type StudioTeam = Partial<Record<"writer" | "director" | "editor" | "reviewer", string>>;
export type StudioCadence = "daily" | "weekly" | "off";
export interface StudioStart {
  brief: string;
  client: string;
  language: "pt" | "en";
  aspect: StudioAspect;
  preference: "economy" | "balanced" | "quality";
  count: number;
  bible: string;
  sources: string[];
  fromReview?: { id: string; version: number };
  referenceId?: string;
  team?: StudioTeam;
  /** With footage, cut directly. A local assembly is available without a language provider. */
  mode: "plan" | "auto" | "local";
  remember: boolean;
  voice?: string;
}
export interface StudioScene {
  label: string;
  prompt: string;
  seconds: number;
  camera: string;
  narration: string;
  caption?: string;
  sourceIndex?: number;
  startMs?: number;
  endMs?: number;
  trimSilence?: boolean;
}
export interface StudioBoard {
  title: string;
  bible: string;
  scenes: StudioScene[];
  summary: string;
}
export interface StudioMetrics {
  views: number;
  retention: number;
  dropAtMs?: number;
  notes: string;
}
export interface StudioPrice {
  model: string;
  quality: string;
  credits: number;
  seconds: number;
}
export interface StudioOutput {
  artifactId: string;
  coverId?: string;
  reviewId: string;
  version: number;
  durationMs: number;
  aspect: StudioAspect;
  kind: "master" | "short" | "trailer" | "translation";
  createdAt: string;
}
export interface StudioSummary {
  id: string;
  revision: number;
  title: string;
  client: string;
  stage: "planning" | "draft" | "quoting" | "quoted" | "generating" | "rendering" | "ready" | "failed" | "stopped";
  updatedAt: string;
  createdAt: string;
  nextAt?: string;
  cadence: StudioCadence;
}
export interface StudioProject extends StudioSummary {
  input: StudioStart;
  sources: { name: string; durationMs: number }[];
  board?: StudioBoard;
  memory: string;
  metrics?: StudioMetrics;
  frames?: (string | null)[];
  framesOnly?: boolean;
  prices?: (StudioPrice | null)[];
  clips: (string | null)[];
  spent: number;
  outputs: StudioOutput[];
  error?: string;
  review?: {
    status: string;
    scenes: { startMs: number; endMs: number; label: string; approved: boolean }[];
    notes: string[];
  };
}
export type StudioAction =
  | { kind: "save" | "quote"; board: StudioBoard; framesOnly?: boolean; skipPreviews?: boolean }
  | { kind: "produce"; credits: number; framesOnly?: boolean }
  | { kind: "stop" | "retry" | "local" | "replan" }
  | {
      kind: "derive";
      format: "short" | "trailer" | "translation";
      aspect: StudioAspect;
      scene: number;
      language?: "pt" | "en";
    }
  | { kind: "schedule"; cadence: StudioCadence; firstAt?: string }
  | { kind: "metrics"; metrics: StudioMetrics };
export interface StudioApi {
  list(orgId: string): Promise<StudioSummary[]>;
  get(orgId: string, id: string): Promise<StudioProject>;
  create(orgId: string, input: StudioStart): Promise<StudioProject>;
  act(orgId: string, id: string, revision: number, action: StudioAction): Promise<StudioProject>;
}
