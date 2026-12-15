/** A scroll test (docs/adr/doug-0191-scroll-test.md) as its maker reads it. */
export type ScrollTestMedia = "image" | "video";
export type ScrollTestSeen = "yes" | "no" | "unsure";

export interface ScrollTestSummary {
  answers: number;
  seen: Record<ScrollTestSeen, number>;
  recalled: number;
  understood: number;
  medianDwellMs: number | null;
  dwellMeasured: number;
}

export interface ScrollTest {
  id: string;
  artifactId: string;
  artifactVersion: number;
  media: ScrollTestMedia;
  caption: string;
  /** What the maker means the piece to offer: never shown to a respondent. */
  offer: string;
  createdAt: string;
  revokedAt: string | null;
  /** The link to share by hand; null once revoked. */
  url: string | null;
  summary: ScrollTestSummary;
}

export interface ScrollTestAnswer {
  id: string;
  recall: string | null;
  seen: ScrollTestSeen;
  understood: string | null;
  dwellMs: number | null;
  createdAt: string;
}

/** What a respondent's page reads: the piece's kind and the caption, nothing else. */
export interface ScrollTestFeed {
  media: ScrollTestMedia;
  caption: string;
  width: number | null;
  height: number | null;
}
