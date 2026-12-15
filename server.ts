import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const execFileAsync = promisify(execFile);

const groupSchema = z.enum(["reopened", "inProgress", "review", "testing", "awaitingMerge", "awaitingRelease", "released", "other"]);
export type Group = z.infer<typeof groupSchema>;

const toneSchema = z.enum(["bad", "warn", "ok", "info", "muted"]);
export type Tone = z.infer<typeof toneSchema>;

const mrSchema = z.object({
  /** Last segment of the project path plus `!iid`, e.g. `app!42`. */
  ref: z.string(),
  url: z.string(),
  state: z.string(),
  draft: z.boolean(),
  conflicts: z.boolean(),
  /** null for merged and closed MRs: their discussions are not read. */
  unresolved: z.number().nullable(),
  pipeline: z.string().nullable(),
  approvals: z.number().nullable(),
  reviewers: z.number(),
  /**
   * From reviewer states: `changesRequested` – some reviewer requested changes; `reReview` – review was requested
   * again after changes had been requested; `inReview` – waiting for the first review; null – nobody to wait for.
   */
  review: z.enum(["changesRequested", "reReview", "inReview"]).nullable(),
  mergeable: z.boolean(),
});
export type MergeRequest = z.infer<typeof mrSchema>;

const reviewMrSchema = mrSchema.extend({
  title: z.string(),
  author: z.string(),
  approvedByMe: z.boolean(),
  /** Your reviewer state in GitLab is `requested_changes`. */
  changesRequestedByMe: z.boolean(),
  /** ISO timestamp when review was requested from you (fallback: MR created_at). */
  reviewSince: z.string(),
});
export type ReviewMergeRequest = z.infer<typeof reviewMrSchema>;

const attentionSchema = z.object({ text: z.string(), tone: toneSchema, url: z.string() });
export type Attention = z.infer<typeof attentionSchema>;

const issueSchema = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  state: z.string().nullable(),
  /** ISO timestamp when the issue entered its current state (fallback: created). */
  stateSince: z.string().nullable(),
  group: groupSchema,
  /** States the YouTrack workflow allows from the current one; filled for resolved issues only. */
  transitions: z.array(z.string()),
  mrs: z.array(mrSchema),
  attention: z.array(attentionSchema),
});
export type Issue = z.infer<typeof issueSchema>;

const snapshotSchema = z.object({
  fetchedAt: z.string(),
  issues: z.array(issueSchema),
  reviewMrs: z.array(reviewMrSchema),
  youtrackError: z.string().nullable(),
  gitlabError: z.string().nullable(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

/** YouTrack project keys to show issues of; empty shows all projects. */
const projectFilterSchema = z.object({ projects: z.array(z.string().min(1).max(50)).max(50) });
const PROJECT_FILTER_KEY = "projectFilter";

export const rpcContract = defineRpcContract({
  snapshot: {
    input: z.object({ refresh: z.boolean() }),
    output: snapshotSchema,
  },
  projectFilter: {
    input: z.object({}),
    output: projectFilterSchema,
  },
  setProjectFilter: {
    input: projectFilterSchema,
    output: projectFilterSchema,
  },
  moveState: {
    input: z.object({
      issueId: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*-\d+$/),
      state: z.string().min(1).max(100),
      comment: z.string().max(4000),
    }),
    output: z.object({ state: z.string().nullable() }),
  },
});

const CACHE_MS = 2 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_MRS_PER_ISSUE = 4;
const DETAIL_CONCURRENCY = 6;
const MAX_GITLAB_PAGES = 5;

type YtCustomField = {
  id?: string;
  name?: string;
  $type?: string;
  value?: { name?: string } | null;
  possibleEvents?: { id?: string; presentation?: string }[];
};
type YtIssue = {
  idReadable: string;
  summary?: string;
  created?: number | null;
  resolved?: number | null;
  customFields?: YtCustomField[];
};
type YtActivity = { timestamp?: number; field?: { name?: string } | null };
type GlMr = {
  iid: number;
  project_id: number;
  web_url: string;
  title: string;
  state: string;
  draft?: boolean;
  source_branch: string;
  has_conflicts?: boolean;
  detailed_merge_status?: string;
  created_at: string;
  updated_at: string;
  author?: { id?: number; name?: string; username?: string };
  references?: { full?: string };
  reviewers?: unknown[];
};

const ISSUE_FIELDS = "idReadable,summary,created,resolved,customFields(id,name,$type,value(name),possibleEvents(id,presentation))";

function parseBaseUrl(raw: string, label: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error(`Set the ${label} in the plugin settings`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}: must be a full http(s) URL`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Invalid ${label}: only http(s) URLs are supported`);
  }
  return trimmed;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// YouTrack summaries in some projects carry the state as a prefix (`[Review] …`),
// which repeats the group the issue is shown in.
function cleanTitle(summary: string): string {
  return summary.replace(/^\s*\[[^\]]*\]\s*/, "").trim() || summary;
}

const NO_VALUES = new Set(["no", "нет", "false"]);

function groupOf(state: string | null, resolved: boolean, hasStateField: boolean): Group {
  if (resolved) return "released";
  if (!hasStateField) return "other";
  const key = (state ?? "").toLowerCase().replace(/[\s_-]/g, "");
  if (key.includes("reopen")) return "reopened";
  if (key.includes("test") || key.startsWith("qa") || key === "verified" || key === "releaseneeded") return "testing";
  if (key.includes("review")) return "review";
  return "inProgress";
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function mapLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    youtrackUrl: { type: "string", label: "YouTrack URL", description: "For example https://youtrack.example.com", default: "" },
    youtrackToken: {
      type: "string",
      label: "YouTrack token",
      description: "Permanent token. When empty, the YOUTRACK_TOKEN environment variable of the bb server is used.",
      secret: true,
    },
    youtrackQuery: {
      type: "string",
      label: "Open issues query",
      description: "YouTrack search for the issues to show.",
      default: "Assignee: me #Unresolved",
    },
    stateField: { type: "string", label: "State field", description: "Custom field that holds the issue state.", default: "State" },
    needTestingField: {
      type: "string",
      label: "Need testing field",
      description: "Custom field that says whether the issue needs testing. With \"no\" here, an issue whose merge requests are all merged is shown as Awaiting release, and an issue in a testing state with unmerged ones as Awaiting merge.",
      default: "Need testing",
    },
    releasedDays: {
      type: "number",
      label: "Show resolved issues for (days)",
      experimental_schema: z.number().int().min(0).max(90),
      default: 14,
    },
    gitlabUrl: { type: "string", label: "GitLab URL", description: "For example https://gitlab.example.com", default: "" },
    gitlabToken: {
      type: "string",
      label: "GitLab token",
      description: "read_api is enough. When empty: GITLAB_TOKEN, then the token glab keeps for this host.",
      secret: true,
    },
    mrLookbackDays: {
      type: "number",
      label: "Merge requests updated within (days)",
      description: "Your MRs are matched to issues by the issue id in the branch name.",
      experimental_schema: z.number().int().min(7).max(365),
      default: 90,
    },
  });

  let cached: { at: number; value: Snapshot } | null = null;
  let inflight: Promise<Snapshot> | null = null;
  let glabToken: { host: string; token: string | null } | null = null;
  let glUser: { base: string; id: number; username: string } | null = null;
  settings.onChange(() => {
    cached = null;
    glabToken = null;
    glUser = null;
  });

  async function youtrackAuth() {
    const s = await settings.get();
    const base = parseBaseUrl(s.youtrackUrl, "YouTrack URL");
    const token = (typeof s.youtrackToken === "string" && s.youtrackToken) || process.env.YOUTRACK_TOKEN || "";
    if (!token) throw new Error("Set the YouTrack token in the plugin settings");
    return { base, token, settings: s };
  }

  async function youtrack<T>(path: string, init?: { method: "POST"; body: unknown }): Promise<T> {
    const { base, token } = await youtrackAuth();
    const response = await fetch(`${base}/api${path}`, {
      method: init?.method ?? "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json" },
      body: init ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`YouTrack ${response.status}: ${detail.slice(0, 200)}`);
    }
    return (await response.json()) as T;
  }

  async function gitlabToken(base: string, configured: string | undefined): Promise<string> {
    if (configured) return configured;
    if (process.env.GITLAB_TOKEN) return process.env.GITLAB_TOKEN;
    const host = new URL(base).host;
    if (glabToken?.host === host && glabToken.token) return glabToken.token;
    let token: string | null = null;
    try {
      const { stdout } = await execFileAsync("glab", ["config", "get", "token", "--host", host], { timeout: 10_000, windowsHide: true });
      token = stdout.trim() || null;
    } catch {
      token = null;
    }
    if (token) glabToken = { host, token };
    if (!token) throw new Error("Set the GitLab token in the plugin settings or log in with glab");
    return token;
  }

  async function readIssues(): Promise<YtIssue[]> {
    const { settings: s } = await youtrackAuth();
    const open = youtrack<YtIssue[]>(`/issues?query=${encodeURIComponent(s.youtrackQuery)}&fields=${ISSUE_FIELDS}&$top=100`);
    const days = s.releasedDays;
    const resolvedFilter = `#Resolved updated: {minus ${days}d} .. Today`;
    const resolvedQuery = /#unresolved\b/i.test(s.youtrackQuery)
      ? s.youtrackQuery.replace(/#unresolved\b/i, resolvedFilter)
      : `Assignee: me ${resolvedFilter}`;
    const resolved =
      days > 0
        ? youtrack<YtIssue[]>(`/issues?query=${encodeURIComponent(resolvedQuery)}&fields=${ISSUE_FIELDS}&$top=50`)
        : Promise.resolve([]);
    const [openIssues, resolvedIssues] = await Promise.all([open, resolved]);
    // `updated` is only a coarse filter: an old issue edited recently also matches it.
    const since = Date.now() - days * 24 * 60 * 60_000;
    const seen = new Set(openIssues.map((issue) => issue.idReadable));
    return [...openIssues, ...resolvedIssues.filter((issue) => !seen.has(issue.idReadable) && (issue.resolved ?? 0) >= since)];
  }

  async function readStateSince(issue: YtIssue, fieldName: string): Promise<string | null> {
    const activities = await youtrack<YtActivity[]>(
      `/issues/${issue.idReadable}/activities?categories=CustomFieldCategory&fields=timestamp,field(name)&$top=200`,
    ).catch(() => null);
    let latest: number | null = null;
    if (activities) {
      for (const act of activities) {
        if (act.field?.name === fieldName && typeof act.timestamp === "number") {
          if (latest === null || act.timestamp > latest) latest = act.timestamp;
        }
      }
    }
    const ts = latest ?? issue.created ?? null;
    return ts != null ? new Date(ts).toISOString() : null;
  }

  async function readMergeRequests(): Promise<{ base: string; token: string; username: string; mrs: GlMr[]; reviewMrs: GlMr[] }> {
    const s = await settings.get();
    const base = parseBaseUrl(s.gitlabUrl, "GitLab URL");
    const token = await gitlabToken(base, typeof s.gitlabToken === "string" ? s.gitlabToken : undefined);
    if (glUser?.base !== base) {
      const me = await gitlab<{ id: number; username: string }>(base, token, "/user");
      glUser = { base, id: me.id, username: me.username };
    }
    const after = new Date(Date.now() - s.mrLookbackDays * 24 * 60 * 60_000).toISOString();
    const [mrs, assignedForReview] = await Promise.all([
      gitlabPaginated<GlMr>(
        base,
        token,
        `/merge_requests?scope=created_by_me&state=all&order_by=updated_at&sort=desc&updated_after=${encodeURIComponent(after)}&per_page=100`,
        MAX_GITLAB_PAGES,
      ),
      gitlabPaginated<GlMr>(
        base,
        token,
        `/merge_requests?state=opened&scope=all&reviewer_id=${glUser.id}&order_by=updated_at&sort=desc&per_page=100`,
        2,
      ).catch(() => []),
    ]);
    const reviewMrs = assignedForReview.filter((mr) => mr.author?.id !== glUser?.id);
    return { base, token, username: glUser.username, mrs, reviewMrs };
  }

  async function gitlabRequest<T>(base: string, token: string, path: string): Promise<{ data: T; nextPage: string }> {
    const response = await fetch(`${base}/api/v4${path}`, {
      headers: { "PRIVATE-TOKEN": token, Accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`GitLab ${response.status} for ${path.split("?")[0]}`);
    return { data: (await response.json()) as T, nextPage: response.headers.get("x-next-page")?.trim() ?? "" };
  }

  async function gitlab<T>(base: string, token: string, path: string): Promise<T> {
    return (await gitlabRequest<T>(base, token, path)).data;
  }

  async function gitlabPaginated<T>(base: string, token: string, path: string, maxPages: number): Promise<T[]> {
    const all: T[] = [];
    let page = "1";
    for (let i = 0; i < maxPages && page; i++) {
      const sep = path.includes("?") ? "&" : "?";
      const { data, nextPage } = await gitlabRequest<T[]>(base, token, `${path}${sep}page=${page}`);
      all.push(...data);
      page = nextPage;
    }
    return all;
  }

  type GlDiscussion = {
    notes?: { resolvable?: boolean; resolved?: boolean; system?: boolean; body?: string; created_at?: string }[];
  };
  type GlApprovals = { approved_by?: { user?: { username?: string } }[] };
  type GlReviewer = { user?: { username?: string }; state?: string };
  type MrDetails = { summary: MergeRequest; approvedByMe: boolean; changesRequestedByMe: boolean; reviewSince: string };

  async function describeMrDetails(base: string, token: string, mr: GlMr, myUsername?: string): Promise<MrDetails> {
    const project = mr.references?.full?.split("!")[0] ?? String(mr.project_id);
    const ref = `${project.split("/").pop()}!${mr.iid}`;
    const summary: MergeRequest = {
      ref,
      url: mr.web_url,
      state: mr.state,
      draft: mr.draft === true,
      conflicts: mr.has_conflicts === true,
      unresolved: null,
      pipeline: null,
      approvals: null,
      reviewers: mr.reviewers?.length ?? 0,
      review: null,
      mergeable: mr.detailed_merge_status === "mergeable",
    };
    if (mr.state !== "opened") {
      return { summary, approvedByMe: false, changesRequestedByMe: false, reviewSince: mr.created_at };
    }
    const prefix = `/projects/${mr.project_id}/merge_requests/${mr.iid}`;
    // Details are best effort: one failed read leaves its field empty instead of hiding the MR.
    const [detail, discussions, approvals, reviewers] = await Promise.all([
      gitlab<{ head_pipeline?: { status?: string } | null }>(base, token, prefix).catch(() => null),
      gitlabPaginated<GlDiscussion>(base, token, `${prefix}/discussions?per_page=100`, MAX_GITLAB_PAGES).catch(() => null),
      gitlab<GlApprovals>(base, token, `${prefix}/approvals`).catch(() => null),
      gitlab<GlReviewer[]>(base, token, `${prefix}/reviewers`).catch(() => null),
    ]);
    summary.pipeline = detail?.head_pipeline?.status ?? null;
    summary.unresolved = discussions
      ? discussions.filter((d) => d.notes?.[0]?.resolvable && !d.notes[0].resolved).length
      : null;
    summary.approvals = approvals ? (approvals.approved_by?.length ?? 0) : null;
    // Re-requesting review resets the reviewer's state to `unreviewed`, so an earlier "requested changes"
    // system note is what tells a second round from the first.
    if (reviewers?.some((r) => r.state === "requested_changes")) summary.review = "changesRequested";
    else if (reviewers?.some((r) => r.state === "unreviewed" || r.state === "review_started")) {
      const hadChangesRequested = discussions?.some((d) => d.notes?.some((n) => n.system && n.body === "requested changes"));
      summary.review = hadChangesRequested ? "reReview" : "inReview";
    }

    const myLower = myUsername?.toLowerCase();
    const approvedByMe = myLower
      ? (approvals?.approved_by?.some((a) => a.user?.username?.toLowerCase() === myLower) ?? false)
      : false;
    const changesRequestedByMe = myLower
      ? (reviewers?.some((r) => r.user?.username?.toLowerCase() === myLower && r.state === "requested_changes") ?? false)
      : false;

    let reviewSince = mr.created_at;
    if (myLower && discussions) {
      const mention = `@${myLower}`;
      let latestReq: string | null = null;
      for (const d of discussions) {
        for (const n of d.notes ?? []) {
          if (!n.system || !n.body || !n.created_at) continue;
          const body = n.body.toLowerCase();
          if (body.includes("requested review") && body.includes(mention)) {
            if (!latestReq || n.created_at > latestReq) latestReq = n.created_at;
          }
        }
      }
      if (latestReq) reviewSince = latestReq;
    }
    return { summary, approvedByMe, changesRequestedByMe, reviewSince };
  }

  function attentionOf(issue: Omit<Issue, "attention">): Attention[] {
    const items: Attention[] = [];
    if (issue.group === "reopened") {
      const withComments = issue.mrs.find((mr) => (mr.unresolved ?? 0) > 0);
      items.push({
        text: withComments ? `Reopened · ${withComments.unresolved} unresolved` : "Reopened",
        tone: "bad",
        url: withComments?.url ?? issue.url,
      });
    }
    for (const mr of issue.mrs) {
      if (mr.state !== "opened") continue;
      if (issue.group === "released") {
        items.push({ text: "Released, MR still open", tone: "warn", url: mr.url });
        continue;
      }
      if (mr.conflicts) items.push({ text: "MR has conflicts", tone: "bad", url: mr.url });
      if (mr.pipeline === "failed") items.push({ text: "CI failed", tone: "bad", url: mr.url });
      if (mr.review === "changesRequested") items.push({ text: "Changes requested", tone: "warn", url: mr.url });
      // While a reviewer holds the MR, open threads are theirs to resolve.
      const awaitsReviewer = mr.review === "inReview" || mr.review === "reReview";
      if (issue.group !== "reopened" && !awaitsReviewer && (mr.unresolved ?? 0) > 0) {
        items.push({ text: `${mr.unresolved} unresolved`, tone: "warn", url: mr.url });
      }
    }
    return items;
  }

  async function buildSnapshot(): Promise<Snapshot> {
    const s = await settings.get();
    const ytBase = s.youtrackUrl.trim().replace(/\/+$/, "");
    const [issuesResult, mrsResult] = await Promise.allSettled([readIssues(), readMergeRequests()]);
    const ytIssues = issuesResult.status === "fulfilled" ? issuesResult.value : [];
    const gl = mrsResult.status === "fulfilled" ? mrsResult.value : null;

    const matched = ytIssues.map((issue) => {
      const pattern = new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(issue.idReadable)}(?![0-9])`, "i");
      // Branch only: titles mention neighbouring issues and link the wrong MR.
      const mrs = (gl?.mrs ?? [])
        .filter((mr) => pattern.test(mr.source_branch))
        .sort((a, b) => {
          const rank = (mr: GlMr) => (mr.state === "opened" ? 0 : mr.state === "merged" ? 1 : 2);
          return rank(a) - rank(b) || b.updated_at.localeCompare(a.updated_at);
        })
        .slice(0, MAX_MRS_PER_ISSUE);
      return { issue, mrs };
    });

    const unique = new Map<string, GlMr>();
    for (const { mrs } of matched) for (const mr of mrs) unique.set(mr.web_url, mr);
    for (const mr of gl?.reviewMrs ?? []) unique.set(mr.web_url, mr);

    const described = new Map<string, MrDetails>();
    const stateSinceByIssue = new Map<string, string | null>();

    await Promise.all([
      gl
        ? (async () => {
            const list = [...unique.values()];
            const results = await mapLimit(list, DETAIL_CONCURRENCY, (mr) =>
              describeMrDetails(gl.base, gl.token, mr, gl.username),
            );
            list.forEach((mr, index) => described.set(mr.web_url, results[index]));
          })()
        : Promise.resolve(),
      ytIssues.length
        ? (async () => {
            const results = await mapLimit(ytIssues, DETAIL_CONCURRENCY, (issue) => {
              const field = issue.customFields?.find((f) => f.name === s.stateField);
              const anyState = field ?? issue.customFields?.find((f) => f.$type?.includes("State"));
              return readStateSince(issue, anyState?.name ?? s.stateField);
            });
            ytIssues.forEach((issue, index) => stateSinceByIssue.set(issue.idReadable, results[index]));
          })()
        : Promise.resolve(),
    ]);

    const issues = matched.map(({ issue, mrs }) => {
      const field = issue.customFields?.find((f) => f.name === s.stateField);
      // Projects with their own state field (named otherwise) still show it, but land in Other.
      const anyState = field ?? issue.customFields?.find((f) => f.$type?.includes("State"));
      const state = anyState?.value?.name ?? null;
      let group = groupOf(state, issue.resolved != null, field !== undefined);
      // Issues without testing are resolved by a robot after the release, so merged ones only wait for it.
      const needTesting = issue.customFields?.find((f) => f.name === s.needTestingField)?.value?.name?.toLowerCase();
      const allMerged = mrs.some((mr) => mr.state === "merged") && mrs.every((mr) => mr.state !== "opened");
      if (group !== "released" && group !== "reopened" && NO_VALUES.has(needTesting ?? "")) {
        if (allMerged) group = "awaitingRelease";
        else if (group === "testing") group = "awaitingMerge";
      }
      const base = {
        id: issue.idReadable,
        title: cleanTitle(issue.summary ?? ""),
        url: `${ytBase}/issue/${issue.idReadable}`,
        state,
        stateSince: stateSinceByIssue.get(issue.idReadable) ?? null,
        group,
        transitions:
          group === "released"
            ? (field?.possibleEvents ?? []).map((e) => e.presentation ?? e.id ?? "").filter(Boolean)
            : [],
        mrs: mrs
          .map((mr) => described.get(mr.web_url)?.summary)
          .filter((mr): mr is MergeRequest => mr !== undefined),
      };
      return { ...base, attention: attentionOf(base) };
    });

    const reviewMrs: ReviewMergeRequest[] = (gl?.reviewMrs ?? [])
      .map((mr): ReviewMergeRequest | null => {
        const info = described.get(mr.web_url);
        if (!info) return null;
        return {
          ...info.summary,
          title: mr.title,
          author: mr.author?.name ?? mr.author?.username ?? "",
          approvedByMe: info.approvedByMe,
          changesRequestedByMe: info.changesRequestedByMe,
          reviewSince: info.reviewSince,
        };
      })
      .filter((mr): mr is ReviewMergeRequest => mr !== null);

    return {
      fetchedAt: new Date().toISOString(),
      issues,
      reviewMrs,
      youtrackError: issuesResult.status === "rejected" ? errorText(issuesResult.reason) : null,
      gitlabError: mrsResult.status === "rejected" ? errorText(mrsResult.reason) : null,
    };
  }

  bb.rpc.register(rpcContract, {
    snapshot: async ({ refresh }) => {
      if (!refresh && cached && Date.now() - cached.at < CACHE_MS) return cached.value;
      // Two surfaces mount at once and both ask; they share one read.
      inflight ??= buildSnapshot().finally(() => {
        inflight = null;
      });
      const value = await inflight;
      if (!value.youtrackError && !value.gitlabError) {
        cached = { at: Date.now(), value };
      }
      return value;
    },
    projectFilter: async () => ({ projects: (await bb.storage.kv.get<string[]>(PROJECT_FILTER_KEY)) ?? [] }),
    setProjectFilter: async ({ projects }) => {
      await bb.storage.kv.set(PROJECT_FILTER_KEY, projects);
      return { projects };
    },
    moveState: async ({ issueId, state, comment }) => {
      const { settings: s } = await youtrackAuth();
      const issue = await youtrack<YtIssue>(`/issues/${issueId}?fields=${ISSUE_FIELDS}`);
      const field = issue.customFields?.find((f) => f.name === s.stateField);
      const allowed = (field?.possibleEvents ?? []).map((e) => e.presentation ?? e.id ?? "");
      // The frontend's list may be stale; only a transition the workflow allows right now is sent.
      if (!allowed.includes(state)) throw new Error(`${issueId}: ${field?.value?.name ?? "?"} → ${state} is not allowed`);
      const quote = (text: string) => (/^[A-Za-z0-9_]+$/.test(text) ? text : `{${text}}`);
      await youtrack("/commands", {
        method: "POST",
        body: {
          query: `${quote(s.stateField)} ${quote(state)}`,
          issues: [{ idReadable: issueId }],
          ...(comment.trim() ? { comment: comment.trim() } : {}),
        },
      });
      cached = null;
      bb.log.info(`${issueId}: state changed to ${state}`);
      const after = await youtrack<YtIssue>(`/issues/${issueId}?fields=${ISSUE_FIELDS}`);
      return { state: after.customFields?.find((f) => f.name === s.stateField)?.value?.name ?? null };
    },
  });
}
