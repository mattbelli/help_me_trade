/**
 * report-document — builds the ONE HTML document every report renders through,
 * so a markdown book and a serv-templated HTML report read as the same
 * publication instead of two unrelated screens.
 *
 * Why HTML and not the native markdown renderer: the rich look lives in serv's
 * `render_report_html` Python template (ai/research/report.py) — a hardcoded
 * f-string, NOT model output. The agents keep writing cheap, robust markdown and
 * the presentation layer is free. Mirrors frontend/lib/report-theme.ts on web:
 * take the report's markup, override its palette with the app's.
 *
 * Type direction "terminal" (founder pick, 2026-08-06): mono throughout, with
 * numbered rules under uppercase section labels and em-dash bullets. Continues
 * the lowercase-mono language the watchlist and tab bar already speak, so a
 * report reads as part of the same instrument rather than a web page bolted on.
 *
 * Two inputs, one output:
 *  - markdown → markdown-it, with the leading `# title` lifted into the
 *    masthead (the screen used to print the title natively above the document,
 *    so it appeared twice).
 *  - html → strip <head>/<style>/<script>, keep the body markup. Serv's
 *    template has a FIXED class vocabulary (hero/badge/meta/summary/metrics/
 *    metric-card/metric-label/metric-value/report-section/panel/dual/citations)
 *    styled by name below. If serv adds a class, style it here.
 */
import MarkdownIt from 'markdown-it';

import type { Colors } from '@/theme';

export type DocMode = 'text' | 'html' | 'markdown';

// Fenced blocks collapse behind a disclosure: the Deep Seek books run up to 92%
// raw candidate JSON (6.3k of 6.8k chars on 2026-08-06), which buried the prose.
// <details> is native browser behavior — no injected JS, no bridge round-trip.
const FENCE_INLINE_MAX_LINES = 8;
const FENCE_PROSE_LANGS = new Set(['', 'text', 'txt', 'md', 'markdown']);

// Headings that open a report are a standfirst, not a section — promoted to a
// styled lead paragraph rather than rendered as another `##`.
const LEAD_HEADINGS = /^(tl;?dr|summary|bottom line|the short version)$/i;

/** Custom scheme the WebView intercepts to route a ticker tap natively. */
export const TICKER_SCHEME = 'hmt-symbol:';

function escapeHtml(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Semantic enrichment — the difference between "styled prose" and a document
 * you can scan. Measured across 11 live books: 6.9% of every word is a numeric
 * token (228 signed %, 279 $ amounts, 244 bare prices), all of which rendered
 * in flat body grey inside an app whose whole language is green/red figures.
 *
 * Four things get marked:
 *  - signed % / $ / number → positive or negative, same semantics as pnlColor
 *  - $ amounts and prices  → tabular figures, lifted out of body color
 *  - known tickers         → tappable, routed natively by the WebView
 *
 * ONE combined regex in a single pass: enriching in stages would re-match the
 * markup an earlier stage just inserted.
 *
 * The leading-boundary capture `(^|[\s(\[—–])` stands in for a lookbehind —
 * Hermes's regex support for those is unreliable — and stops "lesson-4" from
 * reading as negative four. It is re-emitted verbatim in the replacement.
 */
const ENRICH =
  /(^|[\s(\[—–])([+−-])(\$?)(\d[\d,]*(?:\.\d+)?)(%?)|(\$\d[\d,]*(?:\.\d+)?)|\b(\d{2,4}\.\d{2})\b|\b([A-Z][A-Z.]{0,5})\b/g;

/**
 * Tickers that are also ordinary words in this prose. Being on the watchlist is
 * NOT enough to linkify these — found the hard way: ET is Energy Transfer AND
 * Eastern Time, and one flow report alone produced 18 wrong links ("09:41:23 ET
 * — 670x SPX…"). DRAM is both a holding and the commodity the MU writeups
 * discuss. Losing a link on the rare report genuinely about ET beats putting
 * bad links on every report that stamps a time.
 */
const AMBIGUOUS_TICKERS = new Set([
  'ET', 'DRAM', 'ALL', 'IT', 'ON', 'AT', 'AM', 'PM', 'OR', 'SO', 'BY', 'RE', 'GO', 'EOD', 'YTD', 'ATH',
]);

/** `09:41:23 ` / `20:00 ` immediately before a token — it's a timestamp, not a ticker. */
const TIME_BEFORE = /\d{1,2}:\d{2}(?::\d{2})?[\s ]*$/;

function enrichText(escaped: string, symbols: ReadonlySet<string>): string {
  return escaped.replace(
    ENRICH,
    (
      match: string,
      boundary: string | undefined,
      sign: string | undefined,
      signDollar: string | undefined,
      signNum: string | undefined,
      pct: string | undefined,
      dollar: string | undefined,
      price: string | undefined,
      word: string | undefined,
      offset: number,
      whole: string,
    ) => {
      if (sign) {
        const cls = sign === '+' ? 'pos' : 'neg';
        return `${boundary ?? ''}<span class="${cls}">${sign}${signDollar ?? ''}${signNum ?? ''}${pct ?? ''}</span>`;
      }
      if (dollar || price) return `<span class="num">${match}</span>`;
      if (word && symbols.has(word) && !AMBIGUOUS_TICKERS.has(word)) {
        // Guards a watchlisted symbol that also reads as a timezone/suffix.
        if (TIME_BEFORE.test(whole.slice(Math.max(0, offset - 12), offset))) return match;
        return `<a class="tkr" href="${TICKER_SCHEME}${encodeURIComponent(word)}">${word}</a>`;
      }
      return match;
    },
  );
}

/**
 * Enrich the text nodes of an HTML string, never its tags or attributes.
 * Skips pre/code (machine payloads) and anchors (no nested links).
 */
function enrichHtmlBody(html: string, symbols: ReadonlySet<string>): string {
  if (symbols.size === 0 && !html) return html;
  let depth = 0;
  return html
    .split(/(<[^>]*>)/)
    .map((part) => {
      if (part.startsWith('<')) {
        const tag = /^<\s*(\/?)\s*([a-zA-Z0-9]+)/.exec(part);
        const name = tag?.[2]?.toLowerCase();
        if (name === 'pre' || name === 'code' || name === 'script' || name === 'style' || name === 'a') {
          if (tag?.[1]) depth = Math.max(0, depth - 1);
          else if (!part.endsWith('/>')) depth += 1;
        }
        return part;
      }
      return depth > 0 ? part : enrichText(part, symbols);
    })
    .join('');
}

function buildMarkdown(symbols: ReadonlySet<string>): MarkdownIt {
  // html:false — books carry no inline HTML today (verified across 25 live
  // reports) and this keeps model output from injecting markup.
  // breaks:false — the books hard-wrap prose at ~100 chars; honoring those as
  // <br> renders ragged on a phone. Let paragraphs reflow.
  const md = new MarkdownIt({ html: false, linkify: true, breaks: false, typographer: false });

  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    const lang = (token.info || '').trim().split(/\s+/)[0] ?? '';
    const lines = token.content.replace(/\n$/, '').split('\n').length;
    const body = `<pre class="code"><code>${escapeHtml(token.content)}</code></pre>`;
    if (lines <= FENCE_INLINE_MAX_LINES || FENCE_PROSE_LANGS.has(lang.toLowerCase())) return body;
    const label = lang ? `${lang} · ${lines} lines` : `${lines} lines`;
    return `<details class="raw"><summary>${escapeHtml(label)}</summary>${body}</details>`;
  };

  // Tables carry their header text down onto every cell as data-label, which
  // lets the narrow-screen CSS stack each row into a card with labelled fields.
  // Making the reader scroll a table sideways on a 390pt screen is the
  // documented anti-pattern; a stacked list is the recommended replacement.
  let headers: string[] = [];
  let col = 0;
  md.renderer.rules.table_open = (tokens, idx) => {
    headers = [];
    for (let i = idx + 1; i < tokens.length; i += 1) {
      if (tokens[i].type === 'thead_close') break;
      if (tokens[i].type === 'inline' && tokens[i - 1]?.type === 'th_open') {
        headers.push(tokens[i].content);
      }
    }
    return '<div class="tablewrap"><table>';
  };
  md.renderer.rules.tr_open = () => {
    col = 0;
    return '<tr>';
  };
  md.renderer.rules.td_open = () => {
    const label = headers[col];
    col += 1;
    return label ? `<td data-label="${escapeHtml(label).replace(/"/g, '&quot;')}">` : '<td>';
  };
  md.renderer.rules.table_close = () => '</table></div>';

  // Enrich at the TEXT-TOKEN level, not on the rendered HTML string: markdown-it
  // hands us only real prose here, so code spans, fences, and link hrefs are
  // structurally out of reach rather than needing to be regex'd around.
  md.renderer.rules.text = (tokens, idx) =>
    enrichText(escapeHtml(tokens[idx].content), symbols);

  return md;
}

// Cached per symbol set — rebuilding markdown-it on every render is wasteful,
// and the watchlist changes rarely.
let cachedKey = ' ';
let cachedMd = buildMarkdown(new Set());
function markdownFor(symbols: ReadonlySet<string>): MarkdownIt {
  const key = [...symbols].sort().join(',');
  if (key !== cachedKey) {
    cachedKey = key;
    cachedMd = buildMarkdown(symbols);
  }
  return cachedMd;
}

/** Split a leading `# Title` off the markdown so the masthead can own it. */
function liftTitle(markdown: string): { title: string | null; rest: string } {
  const match = markdown.match(/^\s*#\s+(.+?)\s*\n/);
  return match?.[1]
    ? { title: match[1], rest: markdown.slice(match[0].length) }
    : { title: null, rest: markdown };
}

/** Promote a leading TL;DR/Summary section into the standfirst block. */
function promoteLead(html: string): string {
  return html.replace(
    /<h2>([^<]+)<\/h2>\s*(<p>[\s\S]*?<\/p>)/,
    (whole, heading: string, para: string) =>
      LEAD_HEADINGS.test(heading.trim()) ? `<div class="lead">${para}</div>` : whole,
  );
}

/**
 * Keep the body markup of a serv-rendered report, drop its own <head>/<style>.
 * Without this the old regex tag-strip left the whole stylesheet as body TEXT —
 * every flow report opened with ~800 chars of `:root { --bg: #0f1115; ... }`.
 */
export function bodyFromHtml(raw: string): string {
  const stripped = raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '');
  const body = stripped.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  return (body?.[1] ?? stripped)
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<\/?html\b[^>]*>/gi, '');
}

const MONO = `ui-monospace, Menlo, monospace`;

function css(c: Colors): string {
  return `
    :root {
      --bg:${c.surface}; --card:${c.surfaceRaised}; --inset:${c.bgInset};
      --text:${c.text}; --muted:${c.textMuted}; --faint:${c.textFaint};
      --accent:${c.accent}; --warm:${c.warm}; --border:${c.border};
      --positive:${c.positive}; --negative:${c.negative};
    }
    * { box-sizing: border-box; }
    html { -webkit-text-size-adjust: 100%; }
    body {
      margin: 0; background: var(--bg); color: var(--text);
      font-family: ${MONO}; font-size: 13.5px; line-height: 1.66;
      font-variant-numeric: tabular-nums;
      -webkit-font-smoothing: antialiased;
      counter-reset: sec;
      /* Safari-only, and we are ALWAYS in WKWebView — so these are guaranteed
         here in a way they never are on the open web. Opening quotes and
         brackets hang into the margin so the text edge stays optically flush. */
      hanging-punctuation: first allow-end;
      font-optical-sizing: auto;
      text-rendering: optimizeLegibility;
    }
    .wrap { padding: 0 20px 96px; }
    ::selection { background: var(--accent); color: var(--bg); }

    /* text-wrap:pretty reworks the WHOLE paragraph's rag, not just the last
       line — it kills orphans and evens line lengths, which matters most at
       phone measure where a 4-word last line is glaring. Safari 17.5+, refined
       in Safari 26; anything older just wraps normally. balance is for short
       heading blocks only — WebKit calls it bad advice for body copy. */
    p, li, .lead p, .summary, blockquote { text-wrap: pretty; }
    h1, h2, h3, h4, .masthead h1, .hero h1 { text-wrap: balance; }

    /* ── masthead ──────────────────────────────────────────────────────── */
    .masthead { padding: 14px 0 16px; margin-bottom: 26px; border-bottom: 1px solid var(--border); }
    .kicker {
      font-size: 10px; letter-spacing: 0.18em; text-transform: uppercase;
      color: var(--accent); margin-bottom: 9px;
    }
    .masthead h1 {
      font-size: 19px; line-height: 1.32; margin: 0 0 8px;
      font-weight: 600; letter-spacing: -0.01em; color: var(--text);
    }
    .stamp { font-size: 11px; color: var(--faint); letter-spacing: 0.04em; }

    /* ── standfirst ────────────────────────────────────────────────────── */
    .lead { border-left: 2px solid var(--accent); padding-left: 14px; margin: 0 0 26px; }
    .lead p { margin: 0; color: var(--text); }

    /* ── sections ──────────────────────────────────────────────────────── */
    /* Hanging counter: flex keeps a long title ("Execution verification
       (lesson 7: verify fills, not intent)") wrapping beside its number
       rather than under it. */
    h2 {
      display: flex; gap: 9px;
      font-size: 12px; letter-spacing: 0.14em; text-transform: uppercase;
      color: var(--accent); font-weight: 600; line-height: 1.5;
      margin: 34px 0 13px; padding-bottom: 7px; border-bottom: 1px solid var(--border);
    }
    h2::before {
      content: counter(sec, decimal-leading-zero); counter-increment: sec;
      color: var(--faint); font-weight: 400; flex: none;
    }
    h3 { font-size: 13px; color: var(--text); margin: 22px 0 7px; letter-spacing: 0.02em; }
    h4 { font-size: 12.5px; color: var(--muted); margin: 18px 0 6px; letter-spacing: 0.02em; }

    p { margin: 0 0 15px; color: var(--muted); }
    strong { color: var(--text); font-weight: 600; }
    em { color: var(--warm); font-style: normal; }
    a { color: var(--accent); text-decoration: none; border-bottom: 1px solid var(--border); }
    hr { border: 0; border-top: 1px dashed var(--border); margin: 26px 0; }

    ul, ol { margin: 0 0 15px; padding-left: 0; list-style: none; }
    li { margin: 0 0 10px; padding-left: 18px; position: relative; color: var(--muted); }
    li::before { content: '—'; position: absolute; left: 0; color: var(--faint); }
    /* Ordered lists keep their numbers — they're usually a sequence that matters. */
    ol { counter-reset: item; }
    ol > li::before { content: counter(item) '.'; counter-increment: item; }
    blockquote {
      margin: 18px 0; padding: 2px 0 2px 14px;
      border-left: 2px solid var(--border); color: var(--muted);
    }

    /* ── enriched tokens ───────────────────────────────────────────────── */
    /* Same green/red semantics as pnlColor on the watchlist — a report should
       not be the one screen where a −6.4% move is the same color as the prose
       around it. */
    .pos { color: var(--positive); }
    .neg { color: var(--negative); }
    .num { color: var(--text); font-variant-numeric: tabular-nums; }
    a.tkr {
      color: var(--accent); font-weight: 600; letter-spacing: 0.02em;
      text-decoration: none; border-bottom: 1px dotted var(--border);
    }
    a.tkr:active { background: var(--inset); }

    code { background: var(--inset); padding: 1px 5px; border-radius: 3px; font-size: 12.5px; color: var(--warm); }
    pre.code {
      background: var(--inset); border: 1px solid var(--border); border-radius: 8px;
      padding: 12px 14px; overflow-x: auto; font-size: 12px; line-height: 1.5; margin: 0;
    }
    pre.code code { background: none; padding: 0; color: var(--text); font-size: 12px; }

    details.raw { margin: 0 0 18px; }
    details.raw > summary {
      list-style: none; cursor: pointer;
      display: inline-flex; align-items: center; gap: 7px;
      font-family: ${MONO}; font-size: 12px; color: var(--muted);
      background: var(--inset); border: 1px solid var(--border);
      border-radius: 999px; padding: 5px 13px; margin-bottom: 9px;
    }
    details.raw > summary::-webkit-details-marker { display: none; }
    details.raw > summary::before { content: '▸'; color: var(--faint); }
    details.raw[open] > summary::before { content: '▾'; }

    .tablewrap { overflow-x: auto; margin: 0 0 18px; -webkit-overflow-scrolling: touch; }
    table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
    th, td { padding: 7px 12px; text-align: left; border-bottom: 1px solid var(--border); white-space: nowrap; }
    th { color: var(--faint); font-weight: 600; font-size: 10px; text-transform: uppercase; letter-spacing: 0.14em; }
    td { color: var(--muted); }

    /* Below tablet width a table becomes a stack of labelled cards — each row
       its own block, the header text repeated per field via data-label. Beats
       two-axis scrolling, which is the mobile table anti-pattern.
       Tradeoff: VoiceOver stops announcing these as navigable data tables.
       Accepted here — a book report's tables are 3–5 rows of reading material,
       not a grid anyone navigates cell by cell. */
    @media (max-width: 560px) {
      .tablewrap { overflow-x: visible; }
      .tablewrap table, .tablewrap tbody, .tablewrap tr, .tablewrap td { display: block; width: 100%; }
      .tablewrap thead { display: none; }
      .tablewrap tr {
        border: 1px solid var(--border); border-radius: 8px;
        padding: 9px 12px; margin: 0 0 9px;
      }
      .tablewrap td {
        border: 0; padding: 3px 0; white-space: normal;
        display: flex; gap: 12px; justify-content: space-between; align-items: baseline;
      }
      .tablewrap td::before {
        content: attr(data-label); flex: none;
        color: var(--faint); font-size: 10px;
        text-transform: uppercase; letter-spacing: 0.12em;
      }
      /* A cell with no header label spans the card instead of pretending to be
         a labelled field — that's usually the row's prose column. */
      .tablewrap td:not([data-label]) { display: block; color: var(--muted); }
    }

    /* ── serv's HTML report template, mapped onto the same type system ──── */
    .wrap > .hero, header.hero {
      padding: 14px 0 16px; margin-bottom: 26px;
      border-bottom: 1px solid var(--border); background: none; border-radius: 0;
    }
    .hero h1 { font-size: 19px; line-height: 1.32; margin: 0 0 8px; font-weight: 600; letter-spacing: -0.01em; }
    .badge {
      display: inline-block; margin-left: 10px; vertical-align: middle;
      font-size: 10px; letter-spacing: 0.18em; text-transform: uppercase;
      color: var(--accent); background: none; padding: 0;
    }
    .meta { font-size: 11px; color: var(--faint); letter-spacing: 0.04em; }
    .summary { border-left: 2px solid var(--accent); padding-left: 14px; margin: 0 0 26px; color: var(--text); font-size: 13.5px; }

    /* Hairline stat strip, not cards — matches the watchlist's full-bleed rules. */
    .metrics {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(118px, 1fr));
      gap: 0 18px; margin: 0 0 28px; border-top: 1px solid var(--border);
    }
    .metric-card { padding: 12px 0 10px; border-bottom: 1px solid var(--border); background: none; border-radius: 0; }
    .metric-label {
      font-size: 10px; text-transform: uppercase; letter-spacing: 0.14em;
      color: var(--faint); margin-bottom: 5px;
    }
    .metric-value { font-size: 16px; color: var(--text); }

    .report-section { margin: 0 0 8px; }
    .panel { border-left: 2px solid var(--border); padding: 2px 0 2px 14px; margin: 0 0 18px; color: var(--muted); }
    .dual { display: grid; gap: 14px; }
    .citations { font-size: 11.5px; color: var(--faint); }
    .citations a { color: var(--muted); }
  `;
}

export function buildReportDocument({
  content,
  mode,
  colors,
  title,
  kicker,
  stamp,
  symbols,
}: {
  content: string;
  mode: DocMode;
  colors: Colors;
  /** Falls back to the markdown's own leading `# heading`. */
  title?: string | null;
  /** Small uppercase label above the title (report kind, "deep research", …). */
  kicker?: string | null;
  /** Dateline under the title. */
  stamp?: string | null;
  /**
   * Tickers to make tappable. MUST be a real symbol list, never inferred from
   * shape: of 908 ALLCAPS tokens across the live books, ~40% are jargon, not
   * tickers (DMA 54×, AI 45×, VIX 26×, RSI 23×, GTC 19×, EPS 17×, MOO 11×).
   * An unknown symbol simply stays plain text — no false links.
   */
  symbols?: readonly string[];
}): string {
  const tickers: ReadonlySet<string> = new Set(symbols ?? []);
  let inner: string;

  if (mode === 'html') {
    // Serv's template ships its own .hero masthead — don't stack a second one.
    inner = enrichHtmlBody(bodyFromHtml(content), tickers);
  } else {
    const lifted = mode === 'markdown' ? liftTitle(content) : { title: null, rest: content };
    const headline = title ?? lifted.title;
    const masthead = headline
      ? `<div class="masthead">${kicker ? `<div class="kicker">${escapeHtml(kicker)}</div>` : ''}` +
        `<h1>${escapeHtml(headline)}</h1>` +
        `${stamp ? `<div class="stamp">${escapeHtml(stamp)}</div>` : ''}</div>`
      : '';
    const body =
      mode === 'markdown'
        ? promoteLead(markdownFor(tickers).render(lifted.rest))
        : `<pre class="code">${escapeHtml(content)}</pre>`;
    inner = `<div class="wrap">${masthead}${body}</div>`;
  }

  return `<!DOCTYPE html><html><head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no"/>
<style>${css(colors)}</style>
</head><body>${inner}</body></html>`;
}
