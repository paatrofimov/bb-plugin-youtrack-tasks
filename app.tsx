import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, MouseEvent, ReactNode } from "react";
import { definePluginApp, experimental_useAppPanel, useBbContext, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { Attention, Group, Issue, MergeRequest, ReviewMergeRequest, rpcContract, Snapshot, Tone } from "./server";

const POLL_MS = 2 * 60_000;
const FOOTER_LABEL = "YouTrack tasks";
const BADGE_ATTR = "data-youtrack-tasks-badge";
const TAB = { id: "youtrack-tasks", context: { kind: "thread" as const }, availability: "fixed" as const };

const GROUPS: { id: Group; title: string; color: string }[] = [
  { id: "reopened", title: "Reopened", color: "var(--destructive)" },
  { id: "inProgress", title: "In progress", color: "var(--brand, #4e8fd6)" },
  { id: "review", title: "In review", color: "var(--warning, #c79a2e)" },
  { id: "testing", title: "Testing", color: "var(--success, #3fa58a)" },
  { id: "awaitingMerge", title: "Awaiting merge", color: "var(--brand, #4e8fd6)" },
  { id: "awaitingRelease", title: "Awaiting release", color: "var(--muted-foreground)" },
  { id: "released", title: "Released", color: "var(--muted-foreground)" },
  { id: "other", title: "Other", color: "var(--muted-foreground)" },
];

const TONE_STYLE: Record<Tone, CSSProperties> = {
  bad: { color: "var(--destructive-text)", borderColor: "var(--destructive)" },
  warn: { color: "var(--warning-text)", borderColor: "var(--warning)" },
  ok: { color: "var(--success)", borderColor: "var(--success)" },
  info: { color: "var(--brand, #4e8fd6)", borderColor: "var(--brand, #4e8fd6)" },
  muted: {},
};

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type Panel = ReturnType<typeof experimental_useAppPanel>;

// The footer disclosure renders outside the thread view, so its own panel
// controller cannot open a thread tab. Each mounted thread's tab visibility
// hook registers that thread's panel controller here while the thread is open.
const threadPanels = new Map<string, Panel>();

function useRegisterThreadPanel({ threadId }: { threadId: string }): boolean {
  const panel = experimental_useAppPanel();
  useEffect(() => {
    threadPanels.set(threadId, panel);
    return () => {
      if (threadPanels.get(threadId) === panel) threadPanels.delete(threadId);
    };
  }, [threadId, panel]);
  return true;
}
type FocusTarget = Group | "toReview";
type SortDir = "none" | "desc" | "asc";

type StoreState = {
  snapshot: Snapshot | null;
  error: string | null;
  loading: boolean;
  /** Group or section the footer asked the tab to show; the tab scrolls to it once. */
  focusGroup: FocusTarget | null;
  /** YouTrack project keys to show issues of; empty shows all projects. */
  projects: string[];
};

function selectProjects(projects: string[]) {
  setStore({ projects });
  // A failed save keeps the choice on screen until bb reloads.
  storeRpc?.call("setProjectFilter", { projects }).catch(() => undefined);
}

function toggleProject(project: string) {
  const current = storeState.projects;
  selectProjects(current.includes(project) ? current.filter((p) => p !== project) : [...current, project]);
}

// One poll shared by the footer disclosure, its badge and the tab.
let storeState: StoreState = { snapshot: null, error: null, loading: false, focusGroup: null, projects: [] };
const listeners = new Set<() => void>();
let subscribers = 0;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let storeRpc: Rpc | null = null;
let pendingRefresh = false;

function setStore(patch: Partial<StoreState>) {
  storeState = { ...storeState, ...patch };
  for (const listener of listeners) listener();
}

function load(refresh: boolean) {
  if (!storeRpc) return;
  if (storeState.loading) {
    if (refresh) pendingRefresh = true;
    return;
  }
  setStore({ loading: true });
  storeRpc.call("snapshot", { refresh }).then(
    (snapshot) => setStore({ snapshot, error: null, loading: false }),
    (error: unknown) => setStore({ error: error instanceof Error ? error.message : String(error), loading: false }),
  ).finally(() => {
    if (pendingRefresh) {
      pendingRefresh = false;
      load(true);
    }
  });
}

function useTasks() {
  const rpc = useRpc<typeof rpcContract>();
  const state = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => storeState,
  );
  useEffect(() => {
    storeRpc = rpc;
    subscribers += 1;
    if (subscribers === 1) {
      rpc.call("projectFilter", {}).then(({ projects }) => setStore({ projects }), () => undefined);
      load(false);
      pollTimer = setInterval(() => load(false), POLL_MS);
    }
    return () => {
      subscribers -= 1;
      if (subscribers === 0 && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };
  }, [rpc]);
  return state;
}

function ago(iso: string): string {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  return `${Math.round(minutes / 60)} h ago`;
}

function durationMs(iso: string | null): number {
  if (!iso) return -1;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? -1 : Math.max(0, Date.now() - parsed);
}

function durationShort(iso: string | null): string | null {
  const ms = durationMs(iso);
  if (ms < 0) return null;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function sortBySince<T>(items: T[], getSince: (item: T) => string | null, dir: SortDir): T[] {
  if (dir === "none") return items;
  return [...items].sort((a, b) => {
    const da = durationMs(getSince(a));
    const db = durationMs(getSince(b));
    if (da < 0 && db < 0) return 0;
    if (da < 0) return 1;
    if (db < 0) return -1;
    return dir === "desc" ? db - da : da - db;
  });
}

function projectOf(issue: Issue): string {
  return issue.id.slice(0, issue.id.lastIndexOf("-"));
}

function visibleIssues(state: StoreState): Issue[] {
  const issues = state.snapshot?.issues ?? [];
  return state.projects.length ? issues.filter((issue) => state.projects.includes(projectOf(issue))) : issues;
}

function attentionIssues(issues: Issue[]): Issue[] {
  return issues.filter((issue) => issue.attention.length > 0);
}

function counts<K>(issues: Issue[], keyOf: (issue: Issue) => K): Map<K, number> {
  const result = new Map<K, number>();
  for (const issue of issues) result.set(keyOf(issue), (result.get(keyOf(issue)) ?? 0) + 1);
  return result;
}

/** Opens http(s) links through bb so they leave the app for the browser. */
function ExternalLink({ href, className, style, title, children }: { href: string; className?: string; style?: CSSProperties; title?: string; children: ReactNode }) {
  const navigate = useBbNavigate();
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      title={title}
      className={className}
      style={style}
      onClick={(event: MouseEvent) => {
        if (navigate.openUrl(href)) event.preventDefault();
      }}
    >
      {children}
    </a>
  );
}

function IssueId({ issue }: { issue: Issue }) {
  return (
    <ExternalLink href={issue.url} title={`Open ${issue.id} in YouTrack`} className="shrink-0 font-mono text-xs no-underline hover:underline" style={{ color: "var(--brand)" }}>
      {issue.id}
    </ExternalLink>
  );
}

const REVIEW_LABEL: Record<NonNullable<MergeRequest["review"]>, string> = {
  changesRequested: "changes requested",
  reReview: "re-review",
  inReview: "in review",
};

function awaitsReviewer(mr: MergeRequest): boolean {
  return mr.review === "inReview" || mr.review === "reReview";
}

function mrParts(mr: MergeRequest, released: boolean): { text: string; tone: Tone } {
  const parts: string[] = [];
  let tone: Tone = "muted";
  const raise = (next: Tone) => {
    const order: Tone[] = ["muted", "info", "ok", "warn", "bad"];
    if (order.indexOf(next) > order.indexOf(tone)) tone = next;
  };
  if (mr.state === "opened") {
    parts.push(mr.draft ? "draft" : released ? "still open" : mr.review ? REVIEW_LABEL[mr.review] : "open");
    if (released || mr.review === "changesRequested") raise("warn");
    if (mr.conflicts) {
      parts.push("conflicts");
      raise("bad");
    }
    if (mr.unresolved) {
      parts.push(`${mr.unresolved} unresolved`);
      if (!awaitsReviewer(mr)) raise("warn");
    }
    const ci = pipelineLabel(mr.pipeline);
    if (ci) {
      parts.push(ci.text);
      raise(ci.tone);
    }
    if (mr.approvals) parts.push(`${mr.approvals} approval${mr.approvals > 1 ? "s" : ""}`);
    else if (!mr.draft && mr.reviewers === 0) parts.push("no reviewer");
    if (mr.mergeable && mr.approvals && !mr.unresolved) {
      parts.push("ready to merge");
      raise("ok");
    }
  } else {
    parts.push(mr.state);
  }
  return { text: parts.join(" · "), tone };
}

function pipelineLabel(status: string | null): { text: string; tone: Tone } | null {
  if (!status) return null;
  if (status === "success") return { text: "CI passed", tone: "muted" };
  if (status === "failed") return { text: "CI failed", tone: "bad" };
  if (status === "manual") return { text: "CI waiting for manual run", tone: "muted" };
  if (status === "canceled" || status === "skipped") return { text: `CI ${status}`, tone: "muted" };
  return { text: "CI running", tone: "muted" };
}

function MrChip({ mr, released }: { mr: MergeRequest; released: boolean }) {
  const { text, tone } = mrParts(mr, released);
  return (
    <ExternalLink
      href={mr.url}
      title={`Open ${mr.ref} in GitLab`}
      className="whitespace-nowrap rounded-full border px-2 py-px text-[11px] text-muted-foreground no-underline hover:bg-accent"
      style={{ borderColor: "var(--border)", ...TONE_STYLE[tone] }}
    >
      <span className="font-mono">{mr.ref}</span> · {text}
    </ExternalLink>
  );
}

function BackToWork({ issue }: { issue: Issue }) {
  const rpc = useRpc<typeof rpcContract>();
  const [open, setOpen] = useState(false);
  const defaultTarget = issue.transitions.includes("Reopened") ? "Reopened" : (issue.transitions[0] ?? "");
  const [target, setTarget] = useState(defaultTarget);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (issue.transitions.length > 0 && !issue.transitions.includes(target)) {
      setTarget(defaultTarget);
    }
  }, [issue.transitions, target, defaultTarget]);

  if (issue.transitions.length === 0) return null;

  if (!open) {
    return (
      <button type="button" className="shrink-0 rounded-md border bg-secondary px-2 py-0.5 text-[11.5px] text-secondary-foreground hover:bg-accent" onClick={() => setOpen(true)}>
        ↩ Back to work
      </button>
    );
  }
  const submit = () => {
    setBusy(true);
    setError(null);
    rpc.call("moveState", { issueId: issue.id, state: target, comment }).then(
      () => {
        setBusy(false);
        setOpen(false);
        load(true);
      },
      (cause: unknown) => {
        setBusy(false);
        setError(cause instanceof Error ? cause.message : String(cause));
      },
    );
  };
  return (
    <div className="mt-1.5 w-full rounded-md border p-2.5 text-[12.5px]" style={{ background: "var(--surface-recessed)" }}>
      <div className="flex flex-wrap items-center gap-2">
        <b>Move {issue.id} back to work?</b>
        <span className="text-muted-foreground">{issue.state} →</span>
        <select className="rounded border bg-background px-1 py-0.5 text-foreground" value={target} onChange={(event) => setTarget(event.target.value)}>
          {issue.transitions.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>
      <input
        className="my-1.5 w-full rounded-md border bg-background px-2 py-1 text-foreground"
        placeholder="Comment for the task (optional)"
        value={comment}
        maxLength={4000}
        onChange={(event) => setComment(event.target.value)}
      />
      {error ? <div style={{ color: "var(--destructive-text)" }}>{error}</div> : null}
      <div className="flex justify-end gap-1.5">
        <button type="button" className="rounded-md border bg-secondary px-2 py-0.5 text-secondary-foreground" disabled={busy} onClick={() => setOpen(false)}>
          Cancel
        </button>
        <button type="button" className="rounded-md border bg-primary px-2 py-0.5 text-primary-foreground" disabled={busy || !target} onClick={submit}>
          {busy ? "Moving…" : "Move"}
        </button>
      </div>
    </div>
  );
}

function DurationBadge({ since, label }: { since: string | null; label: string }) {
  const text = durationShort(since);
  if (!text || !since) return null;
  return (
    <span
      className="shrink-0 tabular-nums text-[11px] text-muted-foreground"
      title={`${label} since ${new Date(since).toLocaleString()}`}
    >
      {text}
    </span>
  );
}

function IssueRow({ issue }: { issue: Issue }) {
  const released = issue.group === "released";
  return (
    <div className="border-b py-1.5" style={{ borderColor: "var(--border)" }}>
      <div className="flex items-baseline gap-2.5">
        <IssueId issue={issue} />
        <span className="min-w-0 flex-1 truncate" title={issue.title}>
          {issue.title}
        </span>
        <DurationBadge since={issue.stateSince} label={`In ${issue.state ?? issue.group}`} />
        {released || issue.group === "other" ? <span className="shrink-0 text-[11px] text-muted-foreground">{issue.state}</span> : null}
        {released ? <BackToWork issue={issue} /> : null}
      </div>
      <div className="mt-1 flex flex-wrap gap-1.5 pl-4">
        {issue.mrs.length ? issue.mrs.map((mr) => <MrChip key={mr.url} mr={mr} released={released} />) : <span className="rounded-full border px-2 py-px text-[11px] text-muted-foreground">no MR</span>}
      </div>
    </div>
  );
}

function awaitsMyReview(mr: ReviewMergeRequest): boolean {
  return !mr.draft && !mr.approvedByMe && !mr.changesRequestedByMe;
}

function ReviewMrRow({ mr }: { mr: ReviewMergeRequest }) {
  const parts: string[] = [];
  let tone: Tone = mr.approvedByMe ? "ok" : mr.draft ? "muted" : mr.changesRequestedByMe ? "info" : "warn";
  const raise = (next: Tone) => {
    // Conflicts and CI are the author's to fix until they ask for your review again.
    if (!awaitsMyReview(mr)) return;
    const order: Tone[] = ["muted", "info", "ok", "warn", "bad"];
    if (order.indexOf(next) > order.indexOf(tone)) tone = next;
  };
  if (mr.draft) parts.push("draft");
  else if (mr.approvedByMe) parts.push("approved by you");
  else if (mr.changesRequestedByMe) parts.push("changes requested by you");
  else parts.push("awaiting your review");
  if (mr.conflicts) {
    parts.push("conflicts");
    raise("bad");
  }
  if (mr.unresolved) {
    parts.push(`${mr.unresolved} unresolved`);
    raise("warn");
  }
  const ci = pipelineLabel(mr.pipeline);
  if (ci) {
    parts.push(ci.text);
    raise(ci.tone);
  }
  if (mr.approvals) parts.push(`${mr.approvals} approval${mr.approvals > 1 ? "s" : ""}`);

  return (
    <div className={`border-b py-1.5${awaitsMyReview(mr) ? "" : " opacity-50"}`} style={{ borderColor: "var(--border)" }}>
      <div className="flex items-baseline gap-2.5">
        <ExternalLink
          href={mr.url}
          title={`Open ${mr.ref} in GitLab`}
          className="shrink-0 font-mono text-xs no-underline hover:underline"
          style={{ color: "var(--brand)" }}
        >
          {mr.ref}
        </ExternalLink>
        <span className="min-w-0 flex-1 truncate" title={mr.title}>
          {mr.title}
        </span>
        <DurationBadge since={mr.reviewSince} label="In your review" />
        {mr.author ? <span className="shrink-0 text-[11px] text-muted-foreground">{mr.author}</span> : null}
      </div>
      <div className="mt-1 flex flex-wrap gap-1.5 pl-4">
        <ExternalLink
          href={mr.url}
          title={`Open ${mr.ref} in GitLab`}
          className="whitespace-nowrap rounded-full border px-2 py-px text-[11px] text-muted-foreground no-underline hover:bg-accent"
          style={{ borderColor: "var(--border)", ...TONE_STYLE[tone] }}
        >
          {parts.join(" · ")}
        </ExternalLink>
      </div>
    </div>
  );
}

function Problems({ snapshot, error }: { snapshot: Snapshot | null; error: string | null }) {
  const problems = [error, snapshot?.youtrackError, snapshot?.gitlabError].filter(Boolean);
  if (!problems.length) return null;
  return (
    <div className="my-1.5 text-xs" style={{ color: "var(--destructive-text)" }}>
      {problems.map((problem) => (
        <div key={problem}>{problem}</div>
      ))}
    </div>
  );
}

function TasksTab() {
  const state = useTasks();
  const [onlyAttention, setOnlyAttention] = useState(false);
  const [sortDir, setSortDir] = useState<SortDir>("none");
  const sectionRefs = useRef(new Map<FocusTarget, HTMLDivElement>());
  const issues = visibleIssues(state);
  const projects = counts(state.snapshot?.issues ?? [], projectOf);
  const reviewMrs = state.snapshot?.reviewMrs ?? [];
  const shown = onlyAttention ? attentionIssues(issues) : issues;
  // Array.prototype.sort is stable, so the duration order survives within each part.
  const shownReviewMrs = [
    ...sortBySince(onlyAttention ? reviewMrs.filter(awaitsMyReview) : reviewMrs, (mr) => mr.reviewSince, sortDir),
  ].sort((a, b) => Number(awaitsMyReview(b)) - Number(awaitsMyReview(a)));
  const pendingReviewCount = reviewMrs.filter(awaitsMyReview).length;

  useEffect(() => {
    if (!state.focusGroup || !state.snapshot) return;
    setOnlyAttention(false);
    const target = state.focusGroup;
    setStore({ focusGroup: null });
    requestAnimationFrame(() => sectionRefs.current.get(target)?.scrollIntoView({ block: "start" }));
  }, [state.focusGroup, state.snapshot]);

  const cycleSort = () => setSortDir((prev) => (prev === "none" ? "desc" : prev === "desc" ? "asc" : "none"));
  const sortLabel = sortDir === "desc" ? "⏱ ↓" : sortDir === "asc" ? "⏱ ↑" : "⏱ ↕";
  const sortTitle =
    sortDir === "desc"
      ? "Sorted by time: longest first (click for shortest)"
      : sortDir === "asc"
        ? "Sorted by time: shortest first (click to reset)"
        : "Sort by time in status";

  const toggle = (active: boolean, label: string, onClick: () => void, title?: string) => (
    <button type="button" title={title} className={`rounded-full border px-2 py-0.5 ${active ? "bg-accent text-foreground" : ""}`} onClick={onClick}>
      {label}
    </button>
  );

  return (
    <div className="text-[13px]">
      <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        {toggle(!onlyAttention, `All ${issues.length + reviewMrs.length}`, () => setOnlyAttention(false))}
        {toggle(onlyAttention, `Needs attention ${attentionIssues(issues).length + pendingReviewCount}`, () => setOnlyAttention(true))}
        {toggle(sortDir !== "none", sortLabel, cycleSort, sortTitle)}
        <span className="flex-1" />
        <button type="button" className="hover:text-foreground" onClick={() => load(true)} disabled={state.loading}>
          {state.loading ? "updating…" : `↻ ${state.snapshot ? ago(state.snapshot.fetchedAt) : ""}`}
        </button>
      </div>
      {projects.size > 1 || state.projects.length ? (
        <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          {toggle(!state.projects.length, "All projects", () => selectProjects([]))}
          {[...new Set([...projects.keys(), ...state.projects])]
            .sort((a, b) => (projects.get(b) ?? 0) - (projects.get(a) ?? 0))
            .map((project) => (
              <span key={project}>
                {toggle(state.projects.includes(project), `${project} ${projects.get(project) ?? 0}`, () => toggleProject(project), "Click to add or remove this project")}
              </span>
            ))}
        </div>
      ) : null}
      <Problems snapshot={state.snapshot} error={state.error} />
      {!state.snapshot && !state.error ? <div className="py-4 text-muted-foreground">Loading…</div> : null}
      {shownReviewMrs.length ? (
        <div
          ref={(element) => {
            if (element) sectionRefs.current.set("toReview", element);
            else sectionRefs.current.delete("toReview");
          }}
        >
          <div className="mb-0.5 mt-3 flex items-center gap-1.5 text-[11px] uppercase tracking-wide text-muted-foreground">
            <span className="inline-block size-[7px] rounded-full" style={{ background: "var(--warning, #c79a2e)" }} />
            Review requests · {shownReviewMrs.length}
          </div>
          {shownReviewMrs.map((mr) => (
            <ReviewMrRow key={mr.url} mr={mr} />
          ))}
        </div>
      ) : null}
      {GROUPS.map((group) => {
        const items = sortBySince(
          shown.filter((issue) => issue.group === group.id),
          (issue) => issue.stateSince,
          sortDir,
        );
        if (!items.length) return null;
        return (
          <div
            key={group.id}
            ref={(element) => {
              if (element) sectionRefs.current.set(group.id, element);
              else sectionRefs.current.delete(group.id);
            }}
          >
            <div className="mb-0.5 mt-3 flex items-center gap-1.5 text-[11px] uppercase tracking-wide text-muted-foreground">
              <span className="inline-block size-[7px] rounded-full" style={{ background: group.color }} />
              {group.title} · {items.length}
            </div>
            {items.map((issue) => (
              <IssueRow key={issue.id} issue={issue} />
            ))}
          </div>
        );
      })}
      {state.snapshot && !shown.length && !shownReviewMrs.length ? <div className="py-4 text-muted-foreground">Nothing here.</div> : null}
    </div>
  );
}

function AttentionRow({ issue, item }: { issue: Issue; item: Attention }) {
  return (
    <div className="flex items-baseline gap-1.5 overflow-hidden whitespace-nowrap py-0.5 text-xs">
      <IssueId issue={issue} />
      <ExternalLink href={item.url} className="truncate no-underline hover:underline" style={TONE_STYLE[item.tone]}>
        {item.text}
      </ExternalLink>
    </div>
  );
}

function FooterDisclosure({ dismiss }: { dismiss(): void }) {
  const state = useTasks();
  const { threadId } = useBbContext();
  const panel = experimental_useAppPanel();
  const [noThread, setNoThread] = useState(false);
  const issues = visibleIssues(state);
  const reviewMrs = state.snapshot?.reviewMrs ?? [];
  const byGroup = counts(issues, (issue) => issue.group);
  const openTab = (group: FocusTarget | null) => {
    const targetPanel =
      (threadId ? threadPanels.get(threadId) : undefined) ??
      (threadPanels.size === 1 ? threadPanels.values().next().value : undefined) ??
      panel;
    const opened = targetPanel.openTab({ tab: TAB });
    setNoThread(!opened);
    if (opened) {
      setStore({ focusGroup: group });
      dismiss();
    }
  };
  return (
    <div className="p-2 text-xs">
      <div className="flex items-center justify-between font-semibold">
        <span>
          {FOOTER_LABEL}
          {state.projects.length ? <span className="font-normal text-muted-foreground"> · {state.projects.join(", ")}</span> : null}
        </span>
        <button type="button" className="font-normal text-muted-foreground hover:text-foreground" onClick={() => load(true)} disabled={state.loading}>
          {state.loading ? "updating…" : `${state.snapshot ? ago(state.snapshot.fetchedAt) : ""} ↻`}
        </button>
      </div>
      <Problems snapshot={state.snapshot} error={state.error} />
      <div className="my-2 flex flex-wrap gap-1">
        {reviewMrs.length ? (
          <button type="button" className="rounded-full border px-1.5 py-px text-[11.5px] hover:bg-accent" title="Show merge requests where you are a reviewer in the YouTrack tab" onClick={() => openTab("toReview")}>
            Review requests
            <b className="ml-1">{reviewMrs.length}</b>
          </button>
        ) : null}
        {GROUPS.filter((group) => byGroup.get(group.id)).map((group) => (
          <button key={group.id} type="button" className="rounded-full border px-1.5 py-px text-[11.5px] hover:bg-accent" title={`Show ${group.title} in the YouTrack tab`} onClick={() => openTab(group.id)}>
            {group.title}
            <b className="ml-1">{byGroup.get(group.id)}</b>
          </button>
        ))}
      </div>
      {attentionIssues(issues).length ? <div className="mb-0.5 text-[11px] text-muted-foreground">Needs attention</div> : null}
      {attentionIssues(issues).map((issue) => (
        <AttentionRow key={issue.id} issue={issue} item={issue.attention[0]} />
      ))}
      <button type="button" className="mt-1 block w-full text-right text-[11.5px]" style={{ color: "var(--brand)" }} onClick={() => openTab(null)}>
        Open all →
      </button>
      {noThread ? <div className="mt-1 text-right text-[11px] text-muted-foreground">Open a thread: the full list is a tab in its side panel.</div> : null}
    </div>
  );
}

/**
 * The footer item is a host-drawn icon with no badge API, so the count of
 * issues needing attention is attached to that button in the DOM. If bb
 * changes the button's label, the badge just stops appearing.
 */
function FooterBadge() {
  const state = useTasks();
  const count = attentionIssues(visibleIssues(state)).length;
  const countRef = useRef(count);
  countRef.current = count;
  const syncRef = useRef<() => void>(() => {});

  useEffect(() => {
    let cachedButton: HTMLElement | null = null;
    const updateButton = (button: HTMLElement, text: string) => {
      let badge = button.querySelector<HTMLElement>(`[${BADGE_ATTR}]`);
      if (!text) {
        badge?.remove();
        return;
      }
      if (!badge) {
        badge = document.createElement("span");
        badge.setAttribute(BADGE_ATTR, "");
        badge.style.cssText =
          "position:absolute;top:0;right:0;min-width:14px;height:14px;padding:0 3px;box-sizing:border-box;border-radius:7px;" +
          "font-size:10px;line-height:14px;text-align:center;pointer-events:none;background:var(--destructive);color:var(--destructive-foreground)";
        if (getComputedStyle(button).position === "static") button.style.position = "relative";
        button.append(badge);
      }
      if (badge.textContent !== text) badge.textContent = text;
    };
    const sync = () => {
      const text = countRef.current ? String(countRef.current) : "";
      if (cachedButton?.isConnected && cachedButton.getAttribute("aria-label") === FOOTER_LABEL) {
        updateButton(cachedButton, text);
        return;
      }
      cachedButton = null;
      const buttons = Array.from(document.querySelectorAll<HTMLElement>(`button[aria-label="${FOOTER_LABEL}"]`));
      if (buttons.length === 1) cachedButton = buttons[0];
      for (const button of buttons) updateButton(button, text);
    };
    syncRef.current = sync;
    let frame = 0;
    const observer = new MutationObserver(() => {
      const expected = countRef.current ? String(countRef.current) : "";
      if (cachedButton?.isConnected && (cachedButton.querySelector(`[${BADGE_ATTR}]`)?.textContent ?? "") === expected) {
        return;
      }
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        sync();
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    sync();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      for (const badge of Array.from(document.querySelectorAll(`[${BADGE_ATTR}]`))) badge.remove();
    };
  }, []);

  useEffect(() => {
    syncRef.current();
  }, [count]);

  return null;
}

export default definePluginApp((app) => {
  app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: "youtrack-tasks",
    label: FOOTER_LABEL,
    icon: "ListTodo",
    component: FooterDisclosure,
  });
  app.slots.experimental_appOverlay({ id: "footer-badge", component: FooterBadge });
  app.slots.experimental_tab({ ...TAB, title: "YouTrack", icon: "ListTodo", component: TasksTab, useVisible: useRegisterThreadPanel });
  app.commands.register({
    id: "open-tasks",
    title: "Open YouTrack tasks",
    isAvailable: ({ threadId }) => Boolean(threadId),
    run: ({ panel }) => {
      panel.openTab({ tab: TAB });
    },
  });
});
