export type Platform = "github" | "gitlab";

export type RefKind = "issue" | "pr" | "mr" | "auto";

export type RefSource = "url" | "cross-repo" | "shorthand" | "bare-number";

export interface RepoContext {
  platform: Platform;
  host: string;
  repo: string;
  remoteUrl?: string;
  rootDir?: string;
  cwd?: string;
  allowGitlabBang?: boolean;
}

export interface ForgeRef {
  raw: string;
  platform: Platform;
  host: string;
  repo: string | null;
  kind: RefKind;
  number: number;
  title?: string;
  state?: string;
  url?: string;
  line?: number;
  context?: string;
  source?: RefSource;
  key: string;
}

export interface CheckItem {
  name: string;
  status: "pass" | "fail" | "pending";
  raw: string;
}

export interface CommentItem {
  author: string;
  body: string;
  createdAt?: string;
}

export interface ReviewItem {
  author: string;
  state: string;
  body: string;
  createdAt?: string;
}

export interface ForgeItem {
  platform: Platform;
  kind: "issue" | "pr" | "mr";
  number: number;
  repo: string;
  host: string;
  title: string;
  state: string;
  url: string;
  author: string;
  labels: string[];
  assignees: string[];
  branch: string | null;
  reviewDecision: string | null;
  diffStat: string | null;
  checks: CheckItem[];
  reviews?: ReviewItem[];
  body: string;
  createdAt?: string;
  updatedAt?: string;
  comments: CommentItem[];
}

export type FetchResult<T> =
  | { ok: true; item: T }
  | { ok: false; error: string };

export type DiffResult =
  | { ok: true; diff: string }
  | { ok: false; error: string };

export interface PaneState {
  ref: ForgeRef;
  cwd: string;
  blockId: string | null;
  pid: number | null;
  returnBlockId?: string | null;
  sessionId?: string | null;
}

export type ForgeRelation = "assigned" | "created" | "review" | "involved";

export interface MyForgeItem {
  ref: ForgeRef;
  title: string;
  state: string;
  author: string;
  assignees: string[];
  labels: string[];
  updatedAt?: string;
  relations: ForgeRelation[];
}

export interface OpenPaneOptions {
  ref: ForgeRef;
  cwd: string;
  sessionId?: string;
  anchorBlockId?: string;
  windowId?: string;
  mode?: "split" | "floating";
  direction?: "right" | "left" | "above" | "below";
  ratio?: number;
  focus?: boolean;
}
