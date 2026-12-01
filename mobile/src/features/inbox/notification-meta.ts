/**
 * Inbox labelling — the one table mapping serv's notification `kind` to the
 * label a row wears, the filter chip it answers to, and its badge tone; plus
 * the title/body cleanups that stop the feed reading as a wall of near-
 * identical text.
 *
 * Was: a four-way switch whose `default` swept every unlisted kind into
 * "alerts". Against the live feed (150 notifications, 14 distinct kinds) that
 * put ~130 rows under one grey badge and left the Orders and Approvals chips
 * all but empty — `proposal`, `execution`, `fill` and `exit` all fell through
 * the default. Add a kind here rather than growing a default case.
 */
import type { BadgeTone } from '@/components/ui';
import type { FeedNotification } from '@/api/types';

export type InboxCategory = 'approvals' | 'orders' | 'reports' | 'alerts';

interface KindSpec {
  label: string;
  category: InboxCategory;
  tone: BadgeTone;
  /** Kind-name prefix/suffix the badge now carries, so the title needn't. */
  strip?: RegExp;
  /** Lifecycle position within one execution thread; the highest wins the head row. */
  stage?: number;
}

const KINDS: Record<string, KindSpec> = {
  // Approvals — the agent is waiting on the user.
  proposal: { label: 'proposal', category: 'approvals', tone: 'accent', strip: /^Trade proposal:\s*/ },
  proposal_missed: { label: 'expired', category: 'approvals', tone: 'warning' },

  // Orders — money moved, or tried to.
  execution: { label: 'order', category: 'orders', tone: 'accent', stage: 0 },
  fill: { label: 'fill', category: 'orders', tone: 'positive', stage: 1 },
  fill_report: { label: 'fill', category: 'orders', tone: 'positive', stage: 2 },
  exit: { label: 'exit', category: 'orders', tone: 'positive', strip: /^Exit:\s*|\s+—\s+exit\b/g, stage: 2 },
  risk_breaker: { label: 'risk', category: 'orders', tone: 'negative', stage: 3 },
  risk_block: { label: 'blocked', category: 'orders', tone: 'negative', stage: 3 },

  // Reports — something long-form is ready to read.
  report_ready: { label: 'report', category: 'reports', tone: 'accent' },
  research_ready: { label: 'research', category: 'reports', tone: 'accent' },
  scan_ready: { label: 'scan', category: 'reports', tone: 'neutral' },

  // Alerts — the tape, the calendar, the idea ledger, the plumbing.
  idea_triggered: { label: 'idea live', category: 'alerts', tone: 'accent' },
  idea_resolved: { label: 'idea', category: 'alerts', tone: 'neutral' },
  rvol: { label: 'volume', category: 'alerts', tone: 'neutral', strip: /^Unusual volume:\s*/ },
  earnings: { label: 'earnings', category: 'alerts', tone: 'warning', strip: /^Earnings:\s*|\s+—\s+t\d$/g },
  price_alert: { label: 'price', category: 'alerts', tone: 'accent', strip: /^Price alert:\s*/ },
  // Plumbing failures. Nothing to navigate to, so these expand in place.
  ops_alert: { label: 'ops', category: 'alerts', tone: 'negative', strip: /:\s*[a-z]+(?:_[a-z]+)+$/ },
  book_deadman: { label: 'ops', category: 'alerts', tone: 'negative' },
};

const FALLBACK: KindSpec = { label: 'alert', category: 'alerts', tone: 'neutral' };

/** `idea_resolved` carries its outcome in `data.status`, not in the kind. */
const IDEA_TONE: Record<string, BadgeTone> = {
  won: 'positive',
  lost: 'negative',
  expired: 'neutral',
  invalidated: 'neutral',
};

export interface NotificationMeta {
  label: string;
  category: InboxCategory;
  tone: BadgeTone;
  title: string;
  /** Cleaned one-liner; empty when the raw body said nothing the title didn't. */
  body: string;
  stage: number;
  /** Threads one order's lifecycle rows together; null when the row stands alone. */
  threadKey: string | null;
}

/** Serv stamps every execution row with the id, which is how we thread them. */
function threadKeyOf(n: FeedNotification): string | null {
  const id = n.data?.execution_id;
  return typeof id === 'string' && id ? `exec:${id}` : null;
}

/**
 * Order-lifecycle rows carry their real state in `data`, and it's more precise
 * than the kind: three `fill_report`s in the live feed are cancellations.
 */
const ORDER_STATUS: Record<string, { label: string; tone: BadgeTone }> = {
  submitted: { label: 'submitted', tone: 'accent' },
  filled: { label: 'filled', tone: 'positive' },
  partially_filled: { label: 'partial', tone: 'warning' },
  canceled: { label: 'canceled', tone: 'warning' },
  rejected: { label: 'rejected', tone: 'negative' },
};

function orderStatus(n: FeedNotification): string | null {
  const raw = n.data?.outcome ?? n.data?.status;
  return typeof raw === 'string' && raw in ORDER_STATUS ? raw : null;
}

const TONE_RANK: Record<BadgeTone, number> = {
  neutral: 0,
  positive: 1,
  accent: 1,
  warning: 2,
  negative: 3,
};

function toneOf(n: FeedNotification, base: BadgeTone): BadgeTone {
  if (n.kind === 'idea_resolved') {
    const status = typeof n.data?.status === 'string' ? n.data.status : '';
    return IDEA_TONE[status] ?? base;
  }
  // Severity escalates but never de-escalates: a canceled fill_report arrives
  // as `warning` and must not keep the green "fill" tone — but an ops_alert is
  // already the strongest tone we have and `warning` must not soften it.
  const escalated: BadgeTone | null =
    n.severity === 'critical' ? 'negative' : n.severity === 'warning' ? 'warning' : null;
  return escalated && TONE_RANK[escalated] > TONE_RANK[base] ? escalated : base;
}

/** Strip the leading `#`/list chrome off a markdown body for a one-line preview. */
function previewMarkdown(raw: string): string {
  return raw
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .split('\n')
    // The first heading restates the title serv already sent us.
    .filter((line) => !/^\s*#/.test(line))
    .join(' ')
    .replace(/[*_>`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const EXEC_ID = /Execution\s+exec_[0-9a-f]+:?\s*/g;
const LEADING_PUNCT = /^[\s—–·:,-]+/;

function cleanBody(n: FeedNotification, title: string): string {
  let body = (n.body ?? '').trim();
  if (!body) return '';
  if (n.kind === 'report_ready' || n.kind === 'research_ready') body = previewMarkdown(body);
  // "Execution exec_aefad8a3bbe6: 54.0 shares filled" — the id is for logs.
  body = body.replace(EXEC_ID, '').trim();
  // Most bodies open by restating the title ("VIXM" + "VIXM 3.0× normal volume").
  if (title && body.toLowerCase().startsWith(title.toLowerCase())) {
    body = body.slice(title.length).replace(LEADING_PUNCT, '');
  }
  return body.trim();
}

export function notificationMeta(n: FeedNotification): NotificationMeta {
  const spec = KINDS[n.kind] ?? FALLBACK;
  const status = spec.category === 'orders' ? orderStatus(n) : null;
  const known = status ? ORDER_STATUS[status] : undefined;

  let title = (spec.strip ? (n.title ?? '').replace(spec.strip, '') : (n.title ?? '')).trim();
  if (status) {
    // Serv suffixes the state onto the title ("GOOGL canceled", "SELL 54 PAYC
    // — submitted"); the badge says it now, so the title can just name the trade.
    title = title.replace(new RegExp(`[\\s—–-]*${status.replace('_', '[ _]')}$`, 'i'), '').trim();
  }

  return {
    label: known?.label ?? spec.label,
    category: spec.category,
    tone: toneOf(n, known?.tone ?? spec.tone),
    title: title || n.title || spec.label,
    body: cleanBody(n, title),
    stage: spec.stage ?? 0,
    threadKey: threadKeyOf(n),
  };
}
