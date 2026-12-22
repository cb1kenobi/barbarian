import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { formatLastSync, formatNextSync, formatSyncTimestamp, type SyncRun } from './sync-time';
import { sortReviews, type ReviewSort } from './review-sort';
import { authoredReviewCardStatuses, authoredReviewDisplayStatus, countReviewsNeedingApproval, reviewCardStatuses, reviewDisplayStatus, reviewStatusGuide, statusLabel, statusTone } from './review-display';
import { formatElapsed } from './elapsed-time';
import { applyAppearance, SettingsModal, type AppearanceConfig } from './settings';
import { copyStatusUpdate, editStatusText } from './status-editor';
import { restoreFailedChatMessage, shouldSubmitChat } from './chat-editor';
import { renderMarkdown } from './markdown';
import { repositoryBookmark, sortRepositoryBookmarks, type RepositoryBookmark } from './repository-links';
import { sortWorkItems, type WorkSort } from './work-sort';
import { isQueueSearchShortcut, matchesQueueSearch } from './queue-search';
import { useCloseOnEscape } from './escape-layers';
import { ReviewFailure } from './review-failure';
import { greetingForTime } from './greeting';
import { issueProgress } from './issue-display';
import { captureChatScroll, isChatAtBottom, restoredChatScrollTop } from '../../chrome-extension/src/chat-scroll.js';
import {
  backFromAgentRun, closeAgentDrawer, openAgentHistory, openAgentRun, type AgentDrawerState,
} from './agent-drawer.js';

interface WorkItem {
  id: string; repository: string; number: number; title: string; simple_summary: string;
  priority: number; priority_reasons: string[]; status: string; milestone: string | null;
  duplicate_of: string | null; in_progress_pr: string | null; fixed_by: string | null; url: string;
  assignees: string[]; in_progress: boolean; in_progress_source: string | null;
  in_progress_branch: string | null; in_progress_pr_draft: boolean;
  creator: string | null; remote_created_at: string; updated_at: string;
}

interface ReviewFinding {
  id: string; summary: string; body: string; path: string | null; line: number | null;
  url: string; source?: 'local'; resolved: boolean; outdated: boolean;
}

interface Review {
  id: string; repository: string; number: number; title: string; simple_summary: string;
  author: string; url: string; status: string; review_decision: string | null;
  additions: number; deletions: number;
  pending_review_id: string | null; pending_review_comments: number;
  findings_count: number; review_skill: string; workspace_path: string | null; updated_at: string;
  head_sha: string; last_reviewed_sha: string | null;
  last_agent_error: string | null;
  pending_reason: string | null; display_status?: string; priority_score: number;
  remote_created_at: string; remote_updated_at: string; last_agent_review_at: string | null;
  new_commit_count: number; review_round_count: number;
  is_draft: boolean;
  is_authored?: boolean;
  approved?: boolean;
  has_new_feedback?: boolean;
  has_review_activity?: boolean;
  needs_input: boolean;
  issue_counts: { high: number; medium: number; low: number };
  linked_issues?: number[];
  fixed_issues?: FixedIssueReference[];
}

interface FeedbackReview extends Review {
  approved: boolean;
  has_new_feedback: boolean;
  has_review_activity: boolean;
}

interface FixedIssueReference {
  provider: 'github' | 'linear';
  identifier: string;
  url: string | null;
}

interface ChatMessage { id: number; role: string; author: string; content: string; created_at: string }

interface ReviewRound {
  id: number; provider: string; model: string; effort: string; completed_at: string;
  head_sha: string | null; outdated: boolean; status: string; summary: string;
  error: string | null; delivery: string; findings: number | null;
  comments: Array<{ path: string; line: number; body: string; summary: string; url: string }>;
}

interface ReviewTimelineEvent {
  id: string; kind: string; label: string; created_at: string;
  agents: Array<{
    id: number; provider: string; model: string; effort: string; status: string;
    finished_at: string | null; output: string; error: string | null;
  }>;
  outcome: null | { verdict: 'ready' | 'issues'; findings: number; summary: string };
  error: string | null;
}

interface ReviewAgentOption {
  id: string; provider: string; model: string; effort: string; priority: number;
  usedPercent: number | null; available: boolean; usageError?: string;
}

interface ReviewAgentOptions {
  algorithm: 'random' | 'round_robin' | 'priority';
  usageHeadroomPercent: number;
  agents: ReviewAgentOption[];
}

interface ActiveAgent {
  id: number; review_id: string | null; branch_id: string | null;
  repository: string | null; number: number | null; title: string; url: string | null;
  pull_request_url: string | null;
  branch_name: string | null; agent: string; model: string; effort: string;
  task: string; status: string; started_at: string; finished_at: string | null;
}

interface AgentRunDetail extends ActiveAgent {
  command: string;
  prompt: string;
  output: string;
  error: string | null;
}

interface AgentRunPage {
  runs: ActiveAgent[];
  nextBefore: number | null;
}

interface AgentRunStatus {
  status: string;
  finished_at: string | null;
  error: string | null;
}

interface AgentFailureDetail {
  review: { id: string; repository: string; number: number; title: string };
  error: string | null;
  runs: Array<{
    id: number; agent: string; model: string; effort: string; status: string;
    started_at: string; finished_at: string | null; error: string | null; output: string;
  }>;
}

interface ReviewAgentWorkspace {
  branchId: string;
  branchName: string;
  path: string;
}

interface Dashboard {
  profile: { name: string; reviewName: string; timezone: string; githubLogin: string };
  appearance: AppearanceConfig;
  monitor: { intervalMinutes: number; nextSyncAt: string | null };
  repositories?: RepositoryBookmark[];
  activeAgents: ActiveAgent[];
  workQueue: WorkItem[];
  feedback?: FeedbackReview[];
  reviews: Review[];
  metrics: {
    needsAttention: number; queuedIssues?: number; reviewsNeedingApproval?: number;
    agentWorking: number; waiting: number; previousWorkday: Record<string, number>;
  };
  statusDraft: { workday: string; previousWorkday: string; lines: string[]; content: string; stats: Record<string, number> };
  statusDue: boolean;
  lastSync: SyncRun | null;
}

class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

const api = async <T,>(url: string, options?: RequestInit): Promise<T> => {
  const headers = new Headers(options?.headers);
  if (options?.body != null && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const response = await fetch(url, { ...options, headers });
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: response.statusText })) as { error?: string };
    throw new ApiError(body.error || response.statusText, response.status);
  }
  return response.json() as Promise<T>;
};

interface AppError { message: string; connection: boolean }
function appError(caught: unknown): AppError {
  return {
    message: caught instanceof Error ? caught.message : String(caught),
    connection: !(caught instanceof ApiError),
  };
}

function repositoryName(repository: string): string { return repository.split('/').at(-1) || repository; }
function InlineCode({ text }: { text: string }) {
  return <>{text.split(/(`[^`\n]+`)/g).filter(Boolean).map((part, index) =>
    part.startsWith('`') && part.endsWith('`')
      ? <code key={index}>{part.slice(1, -1)}</code>
      : part,
  )}</>;
}
function agentTaskLabel(task: string): string {
  if (task.startsWith('code_review:')) return 'Code review';
  return ({
    chat: 'Review Room', issue_chat: 'Issue Room',
    local_branch_review: 'Local branch review', local_branch_chat: 'Local branch room',
  } as Record<string, string>)[task] || task.replaceAll('_', ' ');
}
function agentTarget(agent: ActiveAgent): string {
  if (agent.repository && agent.number) return `${repositoryName(agent.repository)} #${agent.number}`;
  if (agent.repository && agent.branch_name) return `${repositoryName(agent.repository)} · ${agent.branch_name}`;
  return agent.title || agentTaskLabel(agent.task);
}
function issueAssignee(item: WorkItem, githubLogin: string | undefined): { label: string; mine: boolean } {
  if (!item.assignees.length) return { label: 'Unassigned', mine: false };
  const mine = Boolean(githubLogin && item.assignees.some((login) => login.toLowerCase() === githubLogin.toLowerCase()));
  return { label: mine ? 'Assigned to you' : item.assignees.join(', '), mine };
}

function lastWorkdayTotal(stats: Record<string, number>): number {
  return (stats.pr_created || 0) + (stats.review_completed || 0) + (stats.issue_created || 0) + (stats.issue_resolved || 0);
}

function formatTimelineTime(value: string, timezone?: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'Unknown time';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    month: 'numeric',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

function useScrollableViewport() {
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [scrollable, setScrollable] = useState(false);
  useLayoutEffect(() => {
    if (!viewport) return;
    const update = () => setScrollable(viewport.scrollHeight > viewport.clientHeight + 1);
    const resizeObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update);
    const observeSizes = () => {
      resizeObserver?.disconnect();
      resizeObserver?.observe(viewport);
      for (const child of viewport.children) resizeObserver?.observe(child);
    };
    const mutationObserver = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(() => {
      observeSizes();
      update();
    });
    observeSizes();
    mutationObserver?.observe(viewport, { childList: true, subtree: true, characterData: true });
    window.addEventListener('resize', update);
    update();
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [viewport]);
  return [setViewport, scrollable] as const;
}

function useChatViewport(conversationId: string, lastMessageId: number | undefined, lastMessageContent: string | undefined, pending: boolean) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const conversationIdRef = useRef(conversationId);
  const unmountedSnapshotRef = useRef<ReturnType<typeof captureChatScroll> | undefined>(undefined);
  if (conversationIdRef.current !== conversationId) {
    conversationIdRef.current = conversationId;
    unmountedSnapshotRef.current = undefined;
    pinnedRef.current = true;
  }
  const setViewport = useCallback((viewport: HTMLDivElement | null) => {
    if (!viewport) {
      if (viewportRef.current) unmountedSnapshotRef.current = captureChatScroll(viewportRef.current);
      viewportRef.current = null;
      return;
    }
    viewportRef.current = viewport;
    const snapshot = unmountedSnapshotRef.current;
    unmountedSnapshotRef.current = undefined;
    pinnedRef.current = snapshot?.pinned ?? true;
    viewport.scrollTop = restoredChatScrollTop(snapshot, viewport);
  }, []);
  const onScroll = useCallback(() => {
    const viewport = viewportRef.current;
    if (viewport) pinnedRef.current = isChatAtBottom(viewport);
  }, []);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    if (!pinnedRef.current) return;
    viewport.scrollTop = restoredChatScrollTop(undefined, viewport);
  }, [conversationId, lastMessageId, lastMessageContent, pending]);
  return [setViewport, onScroll] as const;
}

export function App() {
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [selectedReview, setSelectedReview] = useState<string | null>(null);
  const [failedReview, setFailedReview] = useState<string | null>(null);
  const [agentDrawer, setAgentDrawer] = useState<AgentDrawerState>(() => closeAgentDrawer());
  const [showStatus, setShowStatus] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [reviewSort, setReviewSort] = useState<ReviewSort>('priority');
  const [reviewRepository, setReviewRepository] = useState('all');
  const [showDraftReviews, setShowDraftReviews] = useState(false);
  const [showDraftFeedback, setShowDraftFeedback] = useState(false);
  const [workSort, setWorkSort] = useState<WorkSort>('in-progress');
  const [workRepository, setWorkRepository] = useState('all');
  const [queueSearch, setQueueSearch] = useState('');
  const queueSearchRef = useRef<HTMLInputElement>(null);
  const [issueViewportRef, issuesScrollable] = useScrollableViewport();

  const load = useCallback(async () => {
    try {
      const next = await api<Dashboard>('/api/dashboard');
      if (next.repositories === undefined) {
        try {
          const settings = await api<{ config: { repositories: Array<{ name: string }> } }>('/api/settings');
          next.repositories = settings.config.repositories.map(({ name }) => repositoryBookmark(name));
        } catch {
          const names = new Set([...next.workQueue, ...next.reviews, ...(next.feedback || [])].map(({ repository }) => repository));
          next.repositories = [...names].map(repositoryBookmark);
        }
      }
      setDashboard(next);
      setError(null);
    }
    catch (caught) { setError(appError(caught)); }
  }, []);

  useEffect(() => {
    const refreshVisibleDashboard = () => { if (!document.hidden) void load(); };
    void load();
    const interval = window.setInterval(refreshVisibleDashboard, 5_000);
    window.addEventListener('focus', refreshVisibleDashboard);
    document.addEventListener('visibilitychange', refreshVisibleDashboard);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', refreshVisibleDashboard);
      document.removeEventListener('visibilitychange', refreshVisibleDashboard);
    };
  }, [load]);
  useEffect(() => {
    const events = new EventSource('/api/events');
    events.addEventListener('review-updated', () => void load());
    events.addEventListener('dashboard-updated', () => void load());
    return () => events.close();
  }, [load]);
  useEffect(() => { const interval = window.setInterval(() => setNow(Date.now()), 15_000); return () => window.clearInterval(interval); }, []);
  useEffect(() => {
    if (!window.barbarianDesktop) return;
    const focusQueueSearch = (event: globalThis.KeyboardEvent) => {
      if (!isQueueSearchShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      queueSearchRef.current?.focus();
      queueSearchRef.current?.select();
    };
    window.addEventListener('keydown', focusQueueSearch, true);
    return () => window.removeEventListener('keydown', focusQueueSearch, true);
  }, []);
  useEffect(() => {
    if (dashboard?.appearance) applyAppearance(dashboard.appearance);
  }, [dashboard?.appearance.theme, dashboard?.appearance.fontSize, dashboard?.appearance.weapon]);
  const sync = async () => {
    setSyncing(true);
    try { await api('/api/sync', { method: 'POST' }); await load(); }
    catch (caught) { setError(appError(caught)); }
    finally { setSyncing(false); }
  };

  const allReviews = dashboard?.reviews || [];
  const allFeedback = dashboard?.feedback || [];
  const feedback = useMemo(
    () => allFeedback.filter((review) => (showDraftFeedback || !review.is_draft)
      && matchesQueueSearch(review, queueSearch)),
    [allFeedback, queueSearch, showDraftFeedback],
  );
  const displayedReviews = useMemo(
    () => allReviews.filter((review) => showDraftReviews || !review.is_draft),
    [allReviews, showDraftReviews],
  );
  const reviewRepositories = useMemo(() => [...new Set(allReviews.map((review) => review.repository))].sort(), [allReviews]);
  const reviews = useMemo(() => sortReviews(
    displayedReviews.filter((review) => (reviewRepository === 'all' || review.repository === reviewRepository)
      && matchesQueueSearch(review, queueSearch)),
    reviewSort,
  ), [displayedReviews, queueSearch, reviewRepository, reviewSort]);
  const visibleDraftFeedback = feedback.filter((review) => review.is_draft).length;
  const visibleDraftReviews = reviews.filter((review) => review.is_draft).length;
  const repositories = useMemo(() => sortRepositoryBookmarks(dashboard?.repositories || []), [dashboard?.repositories]);
  const visibleReviewsNeedingApproval = countReviewsNeedingApproval(reviews.filter((review) => !review.is_draft));
  const visibleApprovedReviews = reviews.filter((review) => !review.is_draft && reviewDisplayStatus(review) === 'approved').length;
  const allWork = dashboard?.workQueue || [];
  const workRepositories = useMemo(() => [...new Set(allWork.map((item) => item.repository))].sort(), [allWork]);
  const visibleWork = useMemo(() => sortWorkItems(
    allWork.filter((item) => (workRepository === 'all' || item.repository === workRepository) && matchesQueueSearch(item, queueSearch)),
    workSort,
  ), [allWork, queueSearch, workRepository, workSort]);
  const queuedIssueCount = dashboard?.metrics.queuedIssues ?? allWork.length;
  const reviewCount = dashboard?.metrics.reviewsNeedingApproval
    ?? countReviewsNeedingApproval((dashboard?.reviews || []).filter((review) => !review.is_draft));
  const attentionCount = queuedIssueCount + reviewCount;
  const hasPlan = Boolean(dashboard?.statusDraft.lines.length);
  const name = dashboard?.profile.name?.split(' ')[0] || 'Developer';
  const timezone = dashboard?.profile.timezone;
  const date = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'long', month: 'short', day: 'numeric' }).format(now).toUpperCase();
  const greeting = greetingForTime(now, timezone);

  const desktop = Boolean(window.barbarianDesktop);

  return (<>
    {desktop && <div className="desktop-titlebar" aria-hidden="true" />}
    <div className={`shell${desktop ? ' desktop-shell' : ''}`}>
      <aside className="rail">
        <a className="brand" href="#command" aria-label="Scroll to the top"><span aria-hidden="true" /><strong>BARBARIAN</strong></a>
        <nav aria-label="Primary">
          <a href="#feedback"><i>↩</i> Feedback <b>{feedback.length}</b></a>
          <a href="#reviews"><i>◇</i> Reviews <b>{reviews.length}</b></a>
          <a href="#work"><i>◫</i> Work queue <b>{allWork.length}</b></a>
          <button type="button" onClick={() => setAgentDrawer(openAgentHistory())}><i>◷</i> History</button>
        </nav>
        <section className="repo-bookmarks" aria-labelledby="repo-bookmarks-label">
          <span className="rail-label" id="repo-bookmarks-label">REPOSITORIES</span>
          <div className="repo-list">
            {repositories.map((repository) => <a href={repository.url} target="_blank" rel="noreferrer" title={repository.name} key={repository.name}><span>{repositoryName(repository.name)}</span><i aria-hidden="true">↗</i></a>)}
            {!repositories.length && <span className="repo-empty">{dashboard ? 'No repositories configured' : 'Waiting for server…'}</span>}
          </div>
          <section className="active-agents" aria-labelledby="active-agents-label">
            <span className="rail-label" id="active-agents-label">ACTIVE AI AGENTS</span>
            <div className="active-agent-list">
              {(dashboard?.activeAgents || []).map((agent) => <button className="active-agent" type="button" onClick={() => setAgentDrawer(openAgentRun(agent.id))} title={`View ${agentTaskLabel(agent.task)} invocation`} key={agent.id}>
                <span className="active-agent-head"><span><i aria-hidden="true" />{agentTarget(agent)}</span><time>{formatElapsed(agent.started_at, now)}</time></span>
                <small>{agentTaskLabel(agent.task)} · {agent.agent} · {agent.model}</small>
              </button>)}
              {dashboard && !dashboard.activeAgents?.length && <span className="active-agent-empty">No agents running</span>}
            </div>
          </section>
        </section>
        <div className="rail-bottom">
          <div className="sync-dot"><span className={error?.connection ? 'bad' : ''} />{error?.connection ? 'Server offline' : 'Monitoring active'}</div>
          <div className="sync-schedule">
            <span title={formatSyncTimestamp(dashboard?.lastSync?.finished_at, dashboard?.profile.timezone)}>{formatLastSync(dashboard?.lastSync || null, now)}</span>
            <span title={syncing ? undefined : formatSyncTimestamp(dashboard?.monitor.nextSyncAt, dashboard?.profile.timezone)}>{syncing ? 'Next sync right now' : dashboard ? formatNextSync(dashboard.monitor.nextSyncAt, now) : 'Waiting for monitor…'}</span>
          </div>
          <div className="rail-actions">
            <button className="sync rail-sync" disabled={syncing} onClick={() => void sync()}><span className="rail-button-icon" aria-hidden="true">↻</span><span className="rail-button-label">{syncing ? 'Syncing…' : 'Sync'}</span></button>
            <button className="sync rail-sync" onClick={() => setShowSettings(true)}><span className="rail-button-icon settings-gear" aria-hidden="true">⚙</span><span className="rail-button-label">Settings</span></button>
          </div>
        </div>
      </aside>

      <main id="command">
        <header className="dashboard-header">
          <div className="dashboard-welcome">
            <p className="eyebrow">{date}</p>
            <h1>{greeting}, {name}.</h1>
            <p className="subtitle">{dashboard ? `${queuedIssueCount} issue${queuedIssueCount === 1 ? '' : 's'} on your radar · ${reviewCount} PR${reviewCount === 1 ? '' : 's'} to review.` : 'Connecting to your local command center…'}</p>
          </div>
          <section className="briefing">
            <div className="brief-copy"><span className="section-label">STATUS UPDATE</span><h2>{hasPlan ? 'Your update is ready' : 'Your watch list needs attention'}</h2><p>{hasPlan ? 'Review the Slack-ready list before you publish it.' : 'Barbarian cannot prepare an update until repositories are configured and synced.'}</p></div>
            <div className="brief-actions"><span>{dashboard?.statusDraft.lines.length || 0} items ready</span><button onClick={() => setShowStatus(true)} disabled={!dashboard}>Open status update <b>→</b></button></div>
          </section>
        </header>

        {error && <div className="error-banner"><strong>{error.connection ? 'Barbarian server is not reachable.' : 'Barbarian could not complete that request.'}</strong><span>{error.message}</span></div>}

        <div className="metrics" aria-label="Workflow totals">
          <article><strong>{dashboard ? attentionCount : '—'}</strong><span>ON YOUR RADAR</span><small>{dashboard ? `${queuedIssueCount} issues + ${reviewCount} PRs` : 'issues + reviews'}</small></article>
          <article><strong>{dashboard?.metrics.agentWorking ?? '—'}</strong><span>AGENT WORKING</span><small className={dashboard?.metrics.agentWorking ? 'live' : ''}>{dashboard?.metrics.agentWorking ? '● active now' : 'idle'}</small></article>
          <article><strong>{dashboard?.metrics.waiting ?? '—'}</strong><span>WAITING ON OTHERS</span><small>feedback or fixes</small></article>
          <article><strong>{dashboard ? lastWorkdayTotal(dashboard.metrics.previousWorkday) : '—'}</strong><span>DONE LAST WORKDAY</span><small>{dashboard?.statusDraft.previousWorkday || 'not synced'}</small></article>
        </div>

        <div className="queue-search">
          <label htmlFor="queue-search-input">
            <svg className="queue-search-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" /><path d="m12.5 12.5 4 4" /></svg>
            <input ref={queueSearchRef} id="queue-search-input" type="search" aria-label="Search feedback, code reviews, and issues" value={queueSearch} onChange={(event) => setQueueSearch(event.target.value)} placeholder="Search feedback, reviews, and issues by number, title, or description" />
            {queueSearch && <button className="queue-search-clear" type="button" onClick={() => setQueueSearch('')} aria-label="Clear queue search"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" /></svg></button>}
          </label>
        </div>

        <section id="feedback" className="panel feedback-panel">
          <div className="panel-head"><div><span className="section-label">YOUR PULL REQUESTS</span><div className="review-heading"><h2>Feedback</h2><span className="review-count" aria-label={`${feedback.length} matching open pull requests authored by you`}>{feedback.length} PR{feedback.length === 1 ? '' : 's'}</span>{showDraftFeedback && <span className="review-count draft-count" aria-label={`${visibleDraftFeedback} matching draft pull requests authored by you`}>{visibleDraftFeedback} draft{visibleDraftFeedback === 1 ? '' : 's'}</span>}</div></div><label className="review-drafts"><span>Drafts</span><input type="checkbox" checked={showDraftFeedback} onChange={(event) => setShowDraftFeedback(event.target.checked)} /></label></div>
          <div className="review-grid feedback-viewport">
            {feedback.map((review) => <article className="review-card feedback-card" key={review.id} onClick={() => {
              if (!window.getSelection()?.toString()) setSelectedReview(review.id);
            }}>
              <button type="button" className="review-card-open" aria-label={`Open authored PR ${review.repository} #${review.number}: ${review.title}`} />
              <div className="review-card-head"><span><span className="repo">{repositoryName(review.repository)}</span><span className="pr">#{review.number}</span></span><FeedbackBadges review={review} onAgentFailed={() => setFailedReview(review.id)} /></div>
              <h3>{review.title}</h3><p><InlineCode text={review.simple_summary} /></p>
              <ReviewFailure review={review} />
              <footer className="review-card-footer"><ReviewMetadata review={review} timezone={dashboard?.profile.timezone} now={now} /></footer>
            </article>)}
            {!feedback.length && <Empty message={queueSearch && allFeedback.length ? 'No authored pull requests match these filters.' : `You have no open ${showDraftFeedback ? '' : 'ready '}pull requests in the watched repositories.`} />}
          </div>
        </section>

        <section id="reviews" className="panel reviews">
          <div className="panel-head"><div><span className="section-label">CODE REVIEWS</span><div className="review-heading"><h2>Review queue</h2><span className="review-count" aria-label={`${visibleReviewsNeedingApproval} matching non-approved pull requests need your review`}>{visibleReviewsNeedingApproval} to review</span><span className="review-count approved-count" aria-label={`${visibleApprovedReviews} matching pull requests are approved`}>{visibleApprovedReviews} approved</span>{showDraftReviews && <span className="review-count draft-count" aria-label={`${visibleDraftReviews} matching draft pull requests in the review queue`}>{visibleDraftReviews} draft{visibleDraftReviews === 1 ? '' : 's'}</span>}<ReviewStatusInfo /></div></div><div className="queue-controls">
            <label className="review-drafts"><span>Drafts</span><input type="checkbox" checked={showDraftReviews} onChange={(event) => setShowDraftReviews(event.target.checked)} /></label>
            <label className="review-sort queue-repository"><span>Repo</span><select value={reviewRepository} onChange={(event) => setReviewRepository(event.target.value)}><option value="all">All repositories</option>{reviewRepositories.map((repository) => <option value={repository} key={repository}>{repositoryName(repository)}</option>)}</select></label>
            <label className="review-sort"><span>Sort</span><select value={reviewSort} onChange={(event) => setReviewSort(event.target.value as ReviewSort)}><option value="priority">Priority</option><option value="pain">Pain</option><option value="oldest">Oldest</option><option value="newest">Newest</option><option value="repository">Repo name</option></select></label>
          </div></div>
          <div className="review-grid review-viewport">
            {reviews.map((review) => <article className="review-card" key={review.id} onClick={() => {
              if (!window.getSelection()?.toString()) setSelectedReview(review.id);
            }}>
              <button type="button" className="review-card-open" aria-label={`Open review ${review.repository} #${review.number}: ${review.title}`} />
              <div className="review-card-head"><span><span className="repo">{repositoryName(review.repository)}</span><span className="pr">#{review.number}</span></span><ReviewBadges review={review} onAgentFailed={() => setFailedReview(review.id)} /></div>
              <h3>{review.title}</h3><p><InlineCode text={review.simple_summary} /></p>
              <ReviewFailure review={review} />
              <footer className="review-card-footer"><ReviewMetadata review={review} timezone={dashboard?.profile.timezone} now={now} /></footer>
            </article>)}
            {!reviews.length && <Empty message={queueSearch || reviewRepository !== 'all' || showDraftReviews ? 'No code reviews match these filters.' : 'No pull requests currently need your review.'} />}
          </div>
        </section>

        <section id="work" className="panel">
          <div className="panel-head"><div><span className="section-label">YOUR WORK</span><div className="review-heading"><h2>Issue queue</h2><span className="review-count" aria-label={`${visibleWork.length} matching issues in the queue`}>{visibleWork.length} issues</span></div></div><div className="queue-controls">
            <label className="review-sort queue-repository"><span>Repo</span><select value={workRepository} onChange={(event) => setWorkRepository(event.target.value)}><option value="all">All repositories</option>{workRepositories.map((repository) => <option value={repository} key={repository}>{repositoryName(repository)}</option>)}</select></label>
            <label className="review-sort"><span>Sort</span><select value={workSort} onChange={(event) => setWorkSort(event.target.value as WorkSort)}><option value="in-progress">In progress</option><option value="priority">Priority</option><option value="updated">Recently updated</option></select></label>
          </div></div>
          <div ref={issueViewportRef} className={`rows queue-viewport issue-viewport${issuesScrollable ? ' is-scrollable' : ''}`}>
            {visibleWork.map((item, index) => {
              const assignee = issueAssignee(item, dashboard?.profile.githubLogin);
              const progress = issueProgress(item);
              const ageAndCreator = `Opened ${formatElapsed(item.remote_created_at, now)} ago by ${item.creator ? `@${item.creator}` : 'unknown'}`;
              const details = [ageAndCreator, progress, item.milestone, `Priority ${item.priority}${item.priority_reasons.length ? `: ${item.priority_reasons.join(' · ')}` : ''}`].filter(Boolean).join(' · ');
              return <a className="work-row" href={item.url} target="_blank" key={item.id}>
                <span className={`rank ${index === 0 ? 'hot' : index === 1 ? 'warm' : ''}`}>{String(index + 1).padStart(2, '0')}</span>
                <span className="row-body"><span className="issue-key"><span className="repo">{repositoryName(item.repository)}</span><span className="issue-number">#{item.number}</span></span><span className="work-title"><strong>{item.title}</strong><span className={`assignee-label ${assignee.mine ? 'mine' : ''}`}>{assignee.label}</span></span><small>{details}</small></span><span className="chevron">›</span>
              </a>;
            })}
            {!visibleWork.length && <Empty message={allWork.length ? (queueSearch ? 'No issues match this search and repository filter.' : 'No issues match this repository filter.') : 'No assigned or unassigned issues are currently open.'} />}
          </div>
        </section>
      </main>

      {selectedReview && <ReviewDrawer id={selectedReview} revision={[...(dashboard?.reviews || []), ...(dashboard?.feedback || [])].find((review) => review.id === selectedReview)?.updated_at} timezone={dashboard?.profile.timezone} now={now} onClose={() => setSelectedReview(null)} onChanged={load} onAgentFailed={() => setFailedReview(selectedReview)} />}
      {failedReview && <AgentFailureDialog id={failedReview} timezone={timezone} now={now} onClose={() => setFailedReview(null)} />}
      {agentDrawer.view === 'history' && <AgentHistoryDrawer now={now} timezone={timezone} onClose={() => setAgentDrawer(closeAgentDrawer())} onSelect={(id) => setAgentDrawer(openAgentRun(id, true))} />}
      {agentDrawer.view === 'run' && <AgentRunDrawer id={agentDrawer.runId} now={now} onClose={() => setAgentDrawer(closeAgentDrawer())} onStopped={load} {...(agentDrawer.returnToHistory ? { onBack: () => setAgentDrawer(backFromAgentRun(agentDrawer)) } : {})} />}
      {showStatus && dashboard && <StatusDialog dashboard={dashboard} onClose={() => setShowStatus(false)} onSaved={load} />}
      {showSettings && <SettingsModal onClose={() => setShowSettings(false)} onSaved={load} />}
    </div>
  </>);
}

function Empty({ message }: { message: string }) { return <div className="empty"><span>∅</span><p>{message}</p></div>; }

function FeedbackBadges({ review, onAgentFailed }: { review: Pick<Review, 'approved' | 'has_new_feedback' | 'has_review_activity' | 'needs_input' | 'is_draft' | 'status' | 'display_status' | 'pending_review_id' | 'head_sha' | 'last_reviewed_sha'>; onAgentFailed?: () => void }) {
  const statuses = authoredReviewCardStatuses(review);
  return <span className="feedback-badges">
    {review.is_draft && <ReviewStatusBadge status="draft" />}
    {statuses.filter((status) => !review.is_draft || status !== 'ai_unreviewed').map((status) =>
      <ReviewStatusBadge key={status} status={status} {...(onAgentFailed ? { onAgentFailed } : {})} />)}
    <ReviewStatusBadge status={authoredReviewDisplayStatus(review)} />
  </span>;
}

function ReviewBadges({ review, onAgentFailed }: { review: Pick<Review, 'is_draft' | 'status' | 'display_status' | 'pending_review_id'>; onAgentFailed?: () => void }) {
  const statuses = reviewCardStatuses(review.is_draft ? { ...review, display_status: review.status } : review);
  return <span className="feedback-badges">
    {review.is_draft && <ReviewStatusBadge status="draft" />}
    {statuses.map((status) => (!review.is_draft || status !== 'unreviewed')
      && <ReviewStatusBadge key={status} status={status} {...(onAgentFailed ? { onAgentFailed } : {})} />)}
  </span>;
}

function ReviewStatusInfo() {
  return <span className="status-info" tabIndex={0} aria-label="PR status definitions" aria-describedby="review-status-guide">
    <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7.5" /><path d="M10 9v5" /><circle cx="10" cy="6.3" r=".7" fill="currentColor" stroke="none" /></svg>
    <span className="status-guide" id="review-status-guide" role="tooltip">
      <strong>PR statuses</strong>
      {reviewStatusGuide.map(({ status, description }) => <span className="status-guide-row" key={status}>
        <ReviewStatusBadge status={status} /><span>{description}</span>
      </span>)}
    </span>
  </span>;
}

function ReviewStatusBadge({ status, onAgentFailed }: { status: unknown; onAgentFailed?: () => void }) {
  const content = <>
    {status === 'approved' && <svg className="tag-check" viewBox="0 0 12 12" aria-hidden="true"><path d="m1.8 6.2 2.6 2.6 5.8-5.9" /></svg>}
    {statusLabel(status)}
  </>;
  if (status === 'agent_failed' && onAgentFailed) return <span
    className={`tag ${statusTone(status)} failure-trigger`}
    role="button"
    tabIndex={0}
    aria-haspopup="dialog"
    aria-label="View agent failure details"
    onClick={(event) => { event.stopPropagation(); onAgentFailed(); }}
    onKeyDown={(event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      onAgentFailed();
    }}
  >{content}</span>;
  return <span className={`tag ${statusTone(status)}`}>
    {content}
  </span>;
}

function SeverityCounts({ counts }: { counts: Review['issue_counts'] }) {
  const total = counts.high + counts.medium + counts.low;
  return <span className="severity-counts" aria-label={`${counts.high} high, ${counts.medium} medium, and ${counts.low} low severity issues; ${total} total`}>
    <span className="severity high" title={`${counts.high} blocker/high severity`}><SeverityIcon kind="high" />{counts.high}</span>
    <span className="severity medium" title={`${counts.medium} medium severity`}><SeverityIcon kind="medium" />{counts.medium}</span>
    <span className="severity low" title={`${counts.low} low severity/nit`}><SeverityIcon kind="low" />{counts.low}</span>
  </span>;
}

function ReviewMetadata({ review, timezone, now }: { review: Review; timezone: string | undefined; now: number }) {
  return <>
    <small className="review-times">
      <span title={formatSyncTimestamp(review.remote_updated_at, timezone)}>Updated: {formatElapsed(review.remote_updated_at, now)}</span>
      <span title={formatSyncTimestamp(review.last_agent_review_at, timezone)}>Reviewed: {formatElapsed(review.last_agent_review_at, now)}</span>
      <span className="review-rounds" aria-label={`${review.review_round_count ?? 0} agent review ${(review.review_round_count ?? 0) === 1 ? 'round' : 'rounds'}`}>AI Review Rounds: <strong>{review.review_round_count ?? 0}</strong></span>
    </small>
    <small className="line-counts" aria-label={`${review.additions} lines added and ${review.deletions} lines removed`}>
      <span className="lines-added">+{review.additions}</span><span className="lines-removed">−{review.deletions}</span>
    </small>
    <span className="review-signals">
      <SeverityCounts counts={review.issue_counts} />
      <span className="new-commits" aria-label={`${review.new_commit_count} new ${review.new_commit_count === 1 ? 'commit' : 'commits'} since the last agent review`}>
        <strong>{review.new_commit_count}</strong> new {review.new_commit_count === 1 ? 'commit' : 'commits'}
      </span>
    </span>
  </>;
}

function SeverityIcon({ kind }: { kind: 'high' | 'medium' | 'low' }) {
  if (kind === 'high') return <svg className="severity-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
    <path d="M5.2 1.5h5.6l3.7 3.7v5.6l-3.7 3.7H5.2l-3.7-3.7V5.2z" />
    <path d="M8 4.6v4.2M8 11.5h.01" />
  </svg>;
  if (kind === 'medium') return <svg className="severity-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
    <path d="M8 1.5 14.5 14h-13z" />
    <path d="M8 5.3v4M8 11.7h.01" />
  </svg>;
  return <svg className="severity-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
    <circle cx="8" cy="8" r="6.5" />
    <path d="M8 7v4M8 4.5h.01" />
  </svg>;
}

function fixedIssuesForReview(review: Review): FixedIssueReference[] {
  if (review.fixed_issues) return review.fixed_issues;
  return (review.linked_issues || []).map((number) => ({
    provider: 'github',
    identifier: `#${number}`,
    url: `https://github.com/${review.repository}/issues/${number}`,
  }));
}

function FixedIssues({ review }: { review: Review }) {
  const issues = fixedIssuesForReview(review);
  if (!issues.length) return null;
  return <p className="fixed-issues"><strong>Fixes </strong>{issues.map((issue, index) => <span key={`${issue.provider}:${issue.identifier}`}>
    {index > 0 && ', '}{issue.url ? <a href={issue.url} target="_blank" rel="noreferrer">{issue.identifier}</a> : issue.identifier}
  </span>)}</p>;
}

function AgentHistoryDrawer({ now, timezone, onClose, onSelect }: {
  now: number;
  timezone: string | undefined;
  onClose: () => void;
  onSelect: (id: number) => void;
}) {
  const [runs, setRuns] = useState<ActiveAgent[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  useCloseOnEscape(onClose);
  const loadPage = useCallback(async (before: number | null) => {
    setLoading(true);
    setError('');
    try {
      const page = await api<AgentRunPage>(`/api/agent-runs?limit=50${before ? `&before=${before}` : ''}`);
      setRuns((current) => before ? [...current, ...page.runs] : page.runs);
      setNextBefore(page.nextBefore);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void loadPage(null); }, [loadPage]);

  return <div className="drawer-backdrop" onMouseDown={onClose}><aside className="drawer agent-history-drawer" onMouseDown={(event) => event.stopPropagation()}>
    <button className="drawer-close" onClick={onClose}>×</button>
    <span className="section-label">AI AGENTS</span>
    <h2>History</h2>
    <p className="agent-history-intro">Every agent invocation started by Barbarian, newest first.</p>
    {error && <p className="inline-error">{error}</p>}
    <div className="agent-history-list">
      {runs.map((run) => <button type="button" className="agent-history-row" onClick={() => onSelect(run.id)} key={run.id}>
        <span className="agent-history-head"><strong>{agentTarget(run)}</strong><span className={`agent-history-status ${run.status}`}>{run.status}</span></span>
        <span>{agentTaskLabel(run.task)} · {run.agent} · {run.model}</span>
        <time title={formatSyncTimestamp(run.started_at, timezone)}>{formatElapsed(run.started_at, now)} ago</time>
      </button>)}
      {!loading && !runs.length && !error && <p className="agent-history-empty">No agent invocations have been recorded.</p>}
    </div>
    {nextBefore && <button type="button" className="agent-history-more" disabled={loading} onClick={() => void loadPage(nextBefore)}>{loading ? 'Loading…' : 'Load older runs'}</button>}
    {loading && !runs.length && <p className="agent-history-loading">Loading agent history…</p>}
  </aside></div>;
}

function AgentRunDrawer({ id, now, onBack, onClose, onStopped }: {
  id: number;
  now: number;
  onBack?: () => void;
  onClose: () => void;
  onStopped: () => Promise<void>;
}) {
  const [run, setRun] = useState<AgentRunDetail | null>(null);
  const [error, setError] = useState('');
  const [stopping, setStopping] = useState(false);
  useCloseOnEscape(onClose);
  useEffect(() => {
    let active = true;
    let hasDetail = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loadRun = async () => {
      try {
        const value = hasDetail
          ? await api<AgentRunStatus>(`/api/agent-runs/${id}/status`)
          : await api<AgentRunDetail>(`/api/agent-runs/${id}`);
        if (!active) return;
        if (hasDetail && value.status !== 'running') {
          const detail = await api<AgentRunDetail>(`/api/agent-runs/${id}`);
          if (!active) return;
          setRun(detail);
        } else if (hasDetail) setRun((current) => current ? { ...current, ...value } : current);
        else {
          setRun(value as AgentRunDetail);
          hasDetail = true;
        }
        setError('');
        if (value.status === 'running') timer = setTimeout(() => void loadRun(), 1_000);
      } catch (caught) {
        if (!active) return;
        setError(caught instanceof Error ? caught.message : String(caught));
        timer = setTimeout(() => void loadRun(), 3_000);
      }
    };
    void loadRun();
    return () => { active = false; if (timer) clearTimeout(timer); };
  }, [id]);
  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    setError('');
    try {
      await api(`/api/agent-runs/${id}`, { method: 'DELETE' });
      await onStopped();
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setStopping(false);
    }
  };

  return <div className="drawer-backdrop" onMouseDown={onClose}><aside className="drawer agent-run-drawer" onMouseDown={(event) => event.stopPropagation()}>
    {onBack && <button type="button" className="drawer-back" onClick={onBack}>← History</button>}
    <button className="drawer-close" onClick={onClose}>×</button>
    {!run && !error && <p>Loading agent invocation…</p>}
    {error && <p className="inline-error">{error}</p>}
    {run && <div className="agent-run-content">
      <span className="section-label">AI AGENT · {run.status.toUpperCase()}</span>
      <h2>{agentTarget(run)}</h2>
      <div className="drawer-status"><span>{agentTaskLabel(run.task)}</span><span>{run.agent}</span><span>{run.model}</span><span>{run.effort === 'CLI default' ? 'default effort' : `${run.effort} effort`}</span><span>{formatElapsed(run.started_at, now)}</span></div>
      {(run.status === 'running' || run.pull_request_url) && <div className="agent-run-actions">
        {run.status === 'running' && <button type="button" className="kill-agent" disabled={stopping} onClick={() => void stop()}>{stopping ? 'Stopping…' : run.task.startsWith('code_review:') ? 'Kill agent & pause reviews' : 'Kill agent'}</button>}
        {run.pull_request_url && <a className="agent-run-link" href={run.pull_request_url} target="_blank" rel="noreferrer">Open pull request ↗</a>}
      </div>}
      <section className="agent-invocation"><h3>Command</h3><pre><code>{run.command || 'Invocation details were not recorded for this run.'}</code></pre></section>
      <section className="agent-invocation prompt"><h3>Prompt</h3><pre><code>{run.prompt || (run.status === 'running' ? 'Prompt details were not recorded for this run.' : 'Prompts are cleared after an agent run finishes.')}</code></pre></section>
      {run.output && <section className="agent-invocation output"><h3>Output</h3><pre><code>{run.output}</code></pre></section>}
      {run.error && <p className="inline-error">{run.error}</p>}
    </div>}
  </aside></div>;
}

function AgentFailureDialog({ id, timezone, now, onClose }: {
  id: string;
  timezone: string | undefined;
  now: number;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<AgentFailureDetail | null>(null);
  const [loadError, setLoadError] = useState('');
  useCloseOnEscape(onClose);
  useEffect(() => {
    let active = true;
    setDetail(null);
    setLoadError('');
    void api<AgentFailureDetail>(`/api/reviews/${encodeURIComponent(id)}/agent-failure`)
      .then((value) => { if (active) setDetail(value); })
      .catch((caught) => {
        if (active) setLoadError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => { active = false; };
  }, [id]);
  return <div className="modal-backdrop" onMouseDown={onClose}>
    <section className="failure-modal" role="dialog" aria-modal="true" aria-labelledby="agent-failure-title" onMouseDown={(event) => event.stopPropagation()}>
      <button className="drawer-close" type="button" aria-label="Close agent failure details" onClick={onClose}>×</button>
      <span className="section-label">AI REVIEW FAILURE</span>
      <h2 id="agent-failure-title">{detail ? `${repositoryName(detail.review.repository)} #${detail.review.number}` : 'Agent failed'}</h2>
      {detail && <p className="failure-title">{detail.review.title}</p>}
      {!detail && !loadError && <p className="failure-loading">Loading failure details…</p>}
      {loadError && <p className="inline-error">{loadError}</p>}
      {detail && <div className="failure-content">
        <section className="failure-section">
          <h3>Error</h3>
          <pre><code>{detail.error || 'The agent failed without recording an error message.'}</code></pre>
        </section>
        {detail.runs.map((run) => <section className="failure-run" key={run.id}>
          <header>
            <strong>{run.agent}</strong>
            <span>{run.status}</span>
            <span>{run.model}</span>
            <span>{run.effort === 'CLI default' ? 'default effort' : `${run.effort} effort`}</span>
            <time title={formatSyncTimestamp(run.finished_at || run.started_at, timezone)}>{formatElapsed(run.finished_at || run.started_at, now)} ago</time>
          </header>
          {run.error && run.error !== detail.error && <div className="failure-section"><h3>Agent error</h3><pre><code>{run.error}</code></pre></div>}
          {run.output && <div className="failure-section"><h3>Log output</h3><pre><code>{run.output}</code></pre></div>}
        </section>)}
        {!detail.runs.length && <p className="failure-empty">No agent-run log was recorded for this failure.</p>}
      </div>}
    </section>
  </div>;
}

function ReviewAgentPicker({ reviewAgents, busy, onSelect }: { reviewAgents: ReviewAgentOptions | null; busy: boolean; onSelect: (agentId?: string) => void }) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null);
  const automaticAvailable = Boolean(reviewAgents?.agents.some((agent) => agent.available));
  const positionMenu = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const edge = 12;
    const gap = 5;
    const width = Math.min(360, window.innerWidth - edge * 2);
    const left = Math.max(edge, Math.min(rect.right - width, window.innerWidth - width - edge));
    const spaceAbove = Math.max(0, rect.top - gap - edge);
    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - gap - edge);
    const openAbove = spaceBelow < 220 && spaceAbove > spaceBelow;
    setMenuStyle({
      left,
      width,
      maxHeight: Math.min(360, openAbove ? spaceAbove : spaceBelow),
      ...(openAbove ? { bottom: window.innerHeight - rect.top + gap } : { top: rect.bottom + gap }),
    });
  }, []);
  useLayoutEffect(() => {
    if (!open) return;
    positionMenu();
    window.addEventListener('resize', positionMenu);
    window.addEventListener('scroll', positionMenu, true);
    return () => {
      window.removeEventListener('resize', positionMenu);
      window.removeEventListener('scroll', positionMenu, true);
    };
  }, [open, positionMenu]);
  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false);
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopImmediatePropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    window.addEventListener('pointerdown', closeOutside);
    window.addEventListener('keydown', closeOnEscape, true);
    return () => {
      window.removeEventListener('pointerdown', closeOutside);
      window.removeEventListener('keydown', closeOnEscape, true);
    };
  }, [open]);
  const select = (agentId?: string) => {
    setOpen(false);
    onSelect(agentId);
  };

  return <><button ref={triggerRef} className="review-agent-trigger" type="button" aria-label="Choose review agent" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((current) => !current)}>▾</button>{open && createPortal(<div ref={menuRef} className="review-agent-menu" role="menu" style={{ ...menuStyle, visibility: menuStyle ? 'visible' : 'hidden' }}><button type="button" role="menuitem" disabled={busy || !automaticAvailable} onClick={() => select()}><strong>Automatic</strong><span>{reviewAgents?.algorithm.replace('_', ' ') || 'configured routing'}</span></button>{reviewAgents?.agents.map((agent) => <button type="button" role="menuitem" key={agent.id} disabled={busy || !agent.available} title={agent.usageError} onClick={() => select(agent.id)}><strong>{agent.provider}</strong><span>{agent.model || 'CLI default'} · {agent.effort || 'default effort'}{agent.usedPercent === null ? ' · usage unknown' : ` · ${agent.usedPercent}% used`}</span>{agent.usageError && <span className="usage-error">{agent.usageError}</span>}</button>)}{reviewAgents && !reviewAgents.agents.length && <p>No review agents configured.</p>}</div>, document.body)}</>;
}

function ReviewDrawer({ id, revision, timezone, now, onClose, onChanged, onAgentFailed }: { id: string; revision: string | undefined; timezone: string | undefined; now: number; onClose: () => void; onChanged: () => Promise<void>; onAgentFailed: () => void }) {
  const [review, setReview] = useState<Review | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [timeline, setTimeline] = useState<ReviewTimelineEvent[]>([]);
  const [tab, setTab] = useState<'review-room' | 'timeline' | 'findings'>('findings');
  const [findings, setFindings] = useState<ReviewFinding[]>([]);
  const [rounds, setRounds] = useState<ReviewRound[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [agentWorkspace, setAgentWorkspace] = useState<ReviewAgentWorkspace | null>(null);
  const [workspaceWrite, setWorkspaceWrite] = useState(false);
  const [reviewAgents, setReviewAgents] = useState<ReviewAgentOptions | null>(null);
  const chatPending = busy === 'chat';
  const [chatViewportRef, onChatScroll] = useChatViewport(
    id, messages.at(-1)?.id, messages.at(-1)?.content, chatPending,
  );
  const automaticReviewAvailable = Boolean(reviewAgents?.agents.some((agent) => agent.available));
  useCloseOnEscape(onClose);
  const load = useCallback(async () => { const detail = await api<{ review: Review; findings: ReviewFinding[]; rounds?: ReviewRound[]; messages: ChatMessage[]; timeline?: ReviewTimelineEvent[]; agentWorkspace?: ReviewAgentWorkspace | null }>(`/api/reviews/${encodeURIComponent(id)}`); setReview(detail.review); setFindings(detail.findings || []); setRounds(detail.rounds || []); setMessages(detail.messages); setTimeline(detail.timeline || []); setAgentWorkspace(detail.agentWorkspace || null); }, [id, revision]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const controller = new AbortController();
    void api<ReviewAgentOptions>('/api/agents/review-options', { signal: controller.signal })
      .then(setReviewAgents)
      .catch(() => { if (!controller.signal.aborted) setError('Could not load review agent availability.'); });
    return () => controller.abort();
  }, [id]);
  useEffect(() => { setWorkspaceWrite(false); }, [id]);
  const action = async (name: string, operation: () => Promise<unknown>) => { setBusy(name); setError(''); try { await operation(); await load(); await onChanged(); return true; } catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)); return false; } finally { setBusy(''); } };
  const ignore = async () => {
    if (busy || !window.confirm('Ignore this pull request? It will be hidden from Barbarian and automatic agent work will stop.')) return;
    setBusy('ignore');
    setError('');
    try {
      await api(`/api/reviews/${encodeURIComponent(id)}/ignore`, { method: 'POST', body: '{}' });
      await onChanged();
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setBusy('');
    }
  };
  const send = async (event: FormEvent) => { event.preventDefault(); if (busy || !message.trim()) return; const text = message; setMessage(''); const feedbackAnswer = review?.needs_input === true; const sent = await action('chat', () => api(`/api/reviews/${encodeURIComponent(id)}/chat`, { method: 'POST', body: JSON.stringify({ message: text, workspaceWrite, feedbackAnswer, askAgent: !feedbackAnswer }) })); if (!sent) setMessage((current) => restoreFailedChatMessage(text, current)); };
  const submitOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!shouldSubmitChat(event.key, event.shiftKey, event.nativeEvent.isComposing)) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };

  return <div className="drawer-backdrop" onMouseDown={onClose}><aside className="drawer" onMouseDown={(event) => event.stopPropagation()}><button className="drawer-close" onClick={onClose}>×</button>
    {!review ? <p>Loading review…</p> : <><div className="drawer-details"><div className="drawer-review-heading"><span className="section-label">{review.repository} · #{review.number} · BY {review.author.startsWith('@') ? review.author : `@${review.author}`}</span><div className="drawer-status">{review.is_authored ? <FeedbackBadges review={review} onAgentFailed={onAgentFailed} /> : <ReviewBadges review={review} onAgentFailed={onAgentFailed} />}{!review.is_authored && review.pending_reason && <span>Queued: {review.pending_reason.replaceAll('_', ' ')}</span>}</div></div><h2>{review.title}</h2>
      <ReviewFailure review={review} onDetails={onAgentFailed} />
      <div className="drawer-description"><p className="plain-summary"><InlineCode text={review.simple_summary} /></p><FixedIssues review={review} /></div>
      {review.pending_review_id && <p className="plain-summary">{review.pending_review_comments} draft review {review.pending_review_comments === 1 ? 'comment is' : 'comments are'} waiting for you to review and submit on GitHub.</p>}
      <div className="drawer-review-metadata"><ReviewMetadata review={review} timezone={timezone} now={now} /></div>
      <div className="drawer-actions"><div className="review-combo"><button disabled={!!busy || !automaticReviewAvailable} onClick={() => void action('review', () => api(`/api/reviews/${encodeURIComponent(id)}/run-review`, { method: 'POST', body: '{}' }))}>{busy === 'review' ? 'Starting…' : '▶ Agent review'}</button><ReviewAgentPicker reviewAgents={reviewAgents} busy={!!busy} onSelect={(agentId) => void action('review', () => api(`/api/reviews/${encodeURIComponent(id)}/run-review`, { method: 'POST', body: JSON.stringify(agentId ? { agentId } : {}) }))} /></div><button disabled={!!busy} onClick={() => void action('workspace', () => api(`/api/reviews/${encodeURIComponent(id)}/workspace`, { method: 'POST', body: '{}' }))}>{busy === 'workspace' ? 'Cloning & building…' : review.workspace_path ? 'Rebuild workspace' : 'Prepare locally'}</button>{review.workspace_path && <button disabled={!!busy} onClick={() => void action('cleanup', () => api(`/api/reviews/${encodeURIComponent(id)}/workspace`, { method: 'DELETE' }))}>Clean up</button>}<a href={review.pending_review_id ? `${review.url}/files` : review.url} target="_blank">{review.pending_review_id ? 'Review draft on GitHub ↗' : 'Open GitHub ↗'}</a><button className="danger-button" disabled={!!busy} onClick={() => void ignore()}>{busy === 'ignore' ? 'Ignoring…' : 'Ignore PR'}</button></div>
      {review.workspace_path && <code className="workspace-path">{review.workspace_path}</code>}{error && <p className="inline-error">{error}</p>}</div>
      <div className="drawer-tabs" role="tablist" aria-label="Pull request details">
        <button type="button" role="tab" aria-selected={tab === 'findings'} className={tab === 'findings' ? 'active' : ''} onClick={() => setTab('findings')}>Findings</button>
        <button type="button" role="tab" aria-selected={tab === 'review-room'} className={tab === 'review-room' ? 'active' : ''} onClick={() => setTab('review-room')}>Review Room</button>
        <button type="button" role="tab" aria-selected={tab === 'timeline'} className={tab === 'timeline' ? 'active' : ''} onClick={() => setTab('timeline')}>Timeline</button>
      </div>
      {tab === 'findings' ? <section className="review-timeline review-findings" role="tabpanel">
        {rounds.map((round, index) => <details className="review-round" key={round.id} open={index === 0}>
          <summary>Round {rounds.length - index} · {round.findings === null ? (round.status === 'complete' ? 'Completed' : round.status) : round.findings === 0 ? 'No issues found' : `${round.findings} ${round.findings === 1 ? 'issue' : 'issues'} found`}{round.outdated ? ' · Earlier commit' : ''}</summary>
          <p>{formatTimelineTime(round.completed_at, timezone)} · {round.provider}{round.model ? ` · ${round.model}` : ''}{round.effort ? ` · ${round.effort}` : ''}{round.head_sha ? ` · ${round.head_sha.slice(0, 8)}` : ''}</p>
          {round.delivery && <p>{round.delivery}</p>}
          {round.summary && <div className="markdown" dangerouslySetInnerHTML={{ __html: renderMarkdown(round.summary) }} />}
          {round.error && <p className="settings-error">{round.error}</p>}
          {round.findings === null && round.status === 'complete' && !round.summary && <p>No result was retained for this older round.</p>}
          {round.comments.map((comment, ordinal) => <details className="round-finding" key={ordinal} open>
            <summary>{comment.summary}</summary>
            <p><a href={comment.url} target="_blank" rel="noreferrer">{comment.path}:{comment.line}</a></p>
            <div className="markdown" dangerouslySetInnerHTML={{ __html: renderMarkdown(comment.body) }} />
          </details>)}
        </details>)}
        {!!rounds.length && !!findings.length && <h3 className="findings-section-label">Current PR comments</h3>}
        {findings.length ? findings.map((finding) => <details key={finding.id} open={!finding.resolved && !finding.outdated}>
          <summary>{finding.summary}{finding.outdated ? ' · Outdated' : finding.resolved ? ' · Resolved' : ''}</summary>
          <p>{finding.source === 'local' ? 'Saved in Barbarian · ' : ''}<a href={finding.url} target="_blank" rel="noreferrer">{finding.path || 'GitHub'}{finding.line ? `:${finding.line}` : ''}</a></p>
          <div className="markdown" dangerouslySetInnerHTML={{ __html: renderMarkdown(finding.body) }} />
        </details>) : !rounds.length && <p className="timeline-empty">No review results for this pull request.</p>}
      </section> : tab === 'review-room' ? <section className="review-room" role="tabpanel"><div className="chat-log" ref={chatViewportRef} onScroll={onChatScroll}>{!messages.length && <p className="chat-empty">Ask what changed, why it matters, what could break, or how to test it.</p>}{messages.map((entry) => <div className={`message ${entry.role}`} key={entry.id}><span>{entry.author}</span><div className="markdown" dangerouslySetInnerHTML={{ __html: renderMarkdown(entry.content) }} /></div>)}{chatPending && <div className="message assistant chat-pending" role="status" aria-live="polite"><span>agent</span><p className="chat-pending-state"><span className="chat-pending-spinner" aria-hidden="true" /><span>Agent is working…</span></p></div>}</div>
      <form className="chat-form" onSubmit={(event) => void send(event)}>{agentWorkspace && <label className="chat-workspace"><input type="checkbox" checked={workspaceWrite} onChange={(event) => setWorkspaceWrite(event.target.checked)} /><span>Work in local branch <strong>{agentWorkspace.branchName}</strong><small>{agentWorkspace.path}</small></span></label>}<textarea value={message} onChange={(event) => setMessage(event.target.value)} onKeyDown={submitOnEnter} placeholder={review.needs_input ? "Answer Barbarian’s question to resume the feedback fix…" : "Ask about this pull request…"} /></form></section>
      : <section className="review-timeline" role="tabpanel">{timeline.length ? <ol>{timeline.map((event) => <li key={event.id}>
        <time title={formatSyncTimestamp(event.created_at, timezone)}>{formatTimelineTime(event.created_at, timezone)}</time>
        {event.agents.length || event.outcome ? <span className="timeline-agent" tabIndex={0}>{event.label}<span className="timeline-agent-tooltip" role="tooltip">{event.outcome && <span className={`timeline-outcome ${event.outcome.verdict}`}><strong>{event.outcome.verdict === 'ready' ? 'Ready' : `${event.outcome.findings} ${event.outcome.findings === 1 ? 'finding' : 'findings'}`}</strong>{event.outcome.summary && <span>{event.outcome.summary}</span>}</span>}{event.agents.map((agent) => <span className="timeline-run" key={`${event.id}:${agent.id}`}><span className="timeline-run-heading"><strong>{agent.provider}</strong><span>{agent.status}</span></span><span>{agent.model} · {agent.effort === 'CLI default' ? 'default effort' : `${agent.effort} effort`}</span>{agent.error && agent.error !== event.error && <span className="timeline-run-error">{agent.error}</span>}<pre>{agent.output || (agent.status === 'running' ? 'Agent is still running…' : 'No output was retained for this run.')}</pre></span>)}</span></span> : <span>{event.label}</span>}
        {event.error && <span className="timeline-run-error">{event.error}</span>}
      </li>)}</ol> : <p className="timeline-empty">No timeline events have been recorded for this PR yet.</p>}</section>}
    </>}
  </aside></div>;
}

function StatusDialog({ dashboard, onClose, onSaved }: { dashboard: Dashboard; onClose: () => void; onSaved: () => Promise<void> }) {
  const initial = useMemo(() => dashboard.statusDraft.content, [dashboard.statusDraft.content]);
  const [content, setContent] = useState(initial); const [saved, setSaved] = useState(false);
  useCloseOnEscape(onClose);
  const save = async (copy: boolean) => {
    const persist = api('/api/status/today', { method: 'PUT', body: JSON.stringify({ content, personalNote: '', copied: copy }) });
    if (copy) await Promise.all([persist, copyStatusUpdate(content)]);
    else await persist;
    setSaved(true);
    await onSaved();
    if (copy) window.setTimeout(onClose, 600);
  };
  const edit = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const textarea = event.currentTarget;
    const result = editStatusText(content, textarea.selectionStart, textarea.selectionEnd, event.key, event.shiftKey);
    if (!result) return;
    event.preventDefault();
    setContent(result.value);
    window.requestAnimationFrame(() => textarea.setSelectionRange(result.selectionStart, result.selectionEnd));
  };
  return <div className="modal-backdrop" onMouseDown={onClose}><section className="status-modal" onMouseDown={(event) => event.stopPropagation()}><button className="drawer-close" onClick={onClose}>×</button><span className="section-label">STATUS UPDATE · {dashboard.statusDraft.workday}</span><h2>Status update</h2><label>Review and edit today’s update<textarea value={content} onChange={(event) => setContent(event.target.value)} onKeyDown={edit} rows={14} /></label><div className="status-stats"><span>Previous workday</span><b>{dashboard.metrics.previousWorkday.review_completed || 0} reviews</b><b>{dashboard.metrics.previousWorkday.issue_resolved || 0} issues resolved</b><b>{dashboard.metrics.previousWorkday.pr_created || 0} PRs created</b></div><footer><button className="muted-button" onClick={() => void save(false)}>Save changes</button><button onClick={() => void save(true)}>{saved ? 'Copied!' : 'Copy status update'}</button></footer></section></div>;
}
