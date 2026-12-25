/** The participant's workspace supplies the AI. Only the person who asked sees the assembled report. */
export interface CouncilSeat {
  orgId: string;
  agentId: string;
  /** The AI shown when the person chose this agent. The server rejects a stale choice. */
  model: string;
}
export interface CouncilMember extends CouncilSeat {
  name: string;
  role: string;
}
export interface CouncilOpinion extends CouncilMember {
  answer: string | null;
  revision: string | null;
}
export interface CentralCouncil {
  id: string;
  question: string;
  status: "queued" | "running" | "done" | "partial" | "failed" | "cancelled";
  createdAt: string;
  members: CouncilOpinion[];
  conclusion: string | null;
  agreement: string | null;
  disagreement: string | null;
}
export interface CouncilBoard {
  candidates: CouncilMember[];
  councils: CentralCouncil[];
}
export interface StartCouncil {
  question: string;
  members: CouncilSeat[];
  shareOpinions: boolean;
}
export interface DougCouncilApi {
  read(): Promise<CouncilBoard>;
  start(input: StartCouncil): Promise<CentralCouncil>;
  cancel(id: string): Promise<CentralCouncil>;
}
