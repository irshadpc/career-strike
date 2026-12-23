import { randomBytes } from 'node:crypto';
import type { Db } from '../store/db.js';
import { getSettings } from '../store/settings.js';

export const SIGNAL_TTL_HOURS = 48;

export type SignalSource = 'funding' | 'hn_hiring' | 'yc_waas' | 'ats';

export interface HiringSignalInput {
  signalSource: SignalSource;
  companyName: string;
  companyDomain?: string | null;
  companyStage?: string | null;
  companySize?: number | null;
  inferredRoles?: string[];
  title: string;
  summary: string;
  sourceUrl?: string | null;
  score?: number;
}

export interface HiringSignalRecord {
  id: string;
  signalSource: SignalSource;
  companyName: string;
  companyDomain: string | null;
  companyStage: string | null;
  companySize: number | null;
  inferredRoles: string[];
  title: string;
  summary: string;
  sourceUrl: string | null;
  score: number;
  status: 'ACTIVE' | 'ARCHIVED' | 'CONVERTED';
  discoveredAt: string;
  expiresAt: string;
}

const SECTOR_FILTER =
  /\b(fintech|payments|banking|ai|artificial intelligence|llm|machine learning|mobile|ios|android|dev-?tools|developer tools|sdk|api|infrastructure)\b/i;
const STAGE_FILTER = /\b(pre-?seed|seed|series\s*[ab])\b/i;

function id(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

export function computeExpiresAt(discoveredAt: Date, ttlHours = SIGNAL_TTL_HOURS): string {
  return new Date(discoveredAt.getTime() + ttlHours * 60 * 60 * 1000).toISOString();
}

/**
 * Infers likely next engineering hires based on company stage and product/sector keywords.
 */
export function inferNextHires(stage: string | null | undefined, text: string): string[] {
  const roles = new Set<string>();
  const lower = text.toLowerCase();

  if (/\b(ios|swift|mobile|android|react native)\b/.test(lower)) {
    roles.add('Senior iOS Engineer');
  }
  if (/\b(ai|llm|machine learning|ml|applied ai|agents|inference)\b/.test(lower)) {
    roles.add('Applied AI Engineer');
  }
  if (/\b(fintech|payments|ledger|billing|infrastructure|distributed|dev-?tools|rust|golang|systems)\b/.test(lower)) {
    roles.add('Systems Architect');
  }
  if (/\b(dev-?tools|developer tools|sdk|cli|platform)\b/.test(lower)) {
    roles.add('Developer Experience Engineer');
  }

  const stageLower = (stage ?? '').toLowerCase();
  if (/seed/.test(stageLower)) {
    roles.add('Founding Engineer');
  } else if (/series\s*b/.test(stageLower)) {
    roles.add('Staff Engineer');
  } else if (/series\s*a/.test(stageLower)) {
    roles.add('Senior Full-Stack Engineer');
  }

  if (roles.size === 0) {
    roles.add('Senior Software Engineer');
  }

  return [...roles];
}

function extractDomainFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses RSS/Atom XML or JSON funding announcements, filtering for Seed–Series B in fintech, AI, mobile, and dev-tools.
 */
export function parseFundingFeed(rawContent: string): HiringSignalInput[] {
  const trimmed = rawContent.trim();
  if (!trimmed) return [];

  const items: Array<{
    title: string;
    summary: string;
    link: string | null;
    company?: string;
    domain?: string;
    stage?: string;
  }> = [];

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { items?: unknown }).items)
          ? (parsed as { items: unknown[] }).items
          : [];
      for (const entry of arr) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        items.push({
          title: String(e.title ?? e.headline ?? ''),
          summary: String(e.summary ?? e.description ?? e.content ?? ''),
          link: typeof e.url === 'string' ? e.url : typeof e.link === 'string' ? e.link : null,
          company: typeof e.company === 'string' ? e.company : undefined,
          domain: typeof e.domain === 'string' ? e.domain : undefined,
          stage: typeof e.stage === 'string' ? e.stage : undefined,
        });
      }
    } catch {
      return [];
    }
  } else {
    // Simple XML <item> or <entry> parser
    const itemMatches = trimmed.match(/<(?:item|entry)\b[^>]*>[\s\S]*?<\/(?:item|entry)>/gi) ?? [];
    for (const block of itemMatches) {
      const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const descMatch = block.match(
        /<(?:description|summary|content)[^>]*>([\s\S]*?)<\/(?:description|summary|content)>/i,
      );
      const linkMatch = block.match(/<link[^>]*href=["']([^"']+)["']|<link[^>]*>([\s\S]*?)<\/link>/i);
      items.push({
        title: stripHtmlTags(titleMatch?.[1] ?? ''),
        summary: stripHtmlTags(descMatch?.[1] ?? ''),
        link: (linkMatch?.[1] ?? linkMatch?.[2] ?? '').trim() || null,
      });
    }
  }

  const results: HiringSignalInput[] = [];
  for (const item of items) {
    const combined = `${item.title} ${item.summary}`;
    if (!STAGE_FILTER.test(combined) || !SECTOR_FILTER.test(combined)) continue;

    const stageMatch = combined.match(STAGE_FILTER);
    const companyStage = item.stage ?? (stageMatch ? stageMatch[0] : 'Seed');
    const companyMatch = item.title.match(
      /^([A-Z][A-Za-z0-9.&-]{1,40}(?:\s+[A-Z][A-Za-z0-9.&-]{1,30})?)\s+(?:raises|secures|lands|closes|announces)/i,
    );
    const companyName =
      item.company ??
      (companyMatch ? companyMatch[1]!.trim() : item.title.split(/[-–:|]/)[0]!.trim() || 'Stealth Startup');
    const companySize = /series\s*b/i.test(companyStage) ? 90 : /series\s*a/i.test(companyStage) ? 35 : 15;
    const inferredRoles = inferNextHires(companyStage, combined);

    results.push({
      signalSource: 'funding',
      companyName,
      companyDomain: item.domain ?? extractDomainFromUrl(item.link),
      companyStage,
      companySize,
      inferredRoles,
      title: `${companyName} (${companyStage}) — ${inferredRoles[0]}`,
      summary: item.summary || item.title,
      sourceUrl: item.link,
      score: 88,
    });
  }

  return results;
}

/**
 * Parses Hacker News "Who is Hiring" comments/items.
 */
export function parseHnWhoIsHiring(
  comments: Array<{ id?: string | number; text: string; url?: string | null }>,
): HiringSignalInput[] {
  const results: HiringSignalInput[] = [];
  for (const c of comments) {
    const clean = stripHtmlTags(c.text);
    if (!clean || clean.length < 20) continue;
    const firstLine = clean.split(/\r?\n/)[0] ?? clean;
    const parts = firstLine.split('|').map((p) => p.trim());
    const companyName = parts[0]?.slice(0, 80) || 'HN Startup';
    const roleHint = parts[1] || 'Software Engineer';
    const urlMatch = clean.match(/https?:\/\/[^\s)]+/i);
    const domain = extractDomainFromUrl(urlMatch?.[0]);

    results.push({
      signalSource: 'hn_hiring',
      companyName,
      companyDomain: domain,
      companyStage: 'HN Who is Hiring',
      companySize: 30,
      inferredRoles: [roleHint, ...inferNextHires(null, clean)].slice(0, 3),
      title: `${companyName} — ${roleHint}`,
      summary: clean.slice(0, 400),
      sourceUrl: c.url ?? (c.id ? `https://news.ycombinator.com/item?id=${c.id}` : (urlMatch?.[0] ?? null)),
      score: 82,
    });
  }
  return results;
}

/**
 * Parses YC Work at a Startup listings.
 */
export function parseYcWaasListings(
  listings: Array<{
    companyName: string;
    companyDomain?: string | null;
    batch?: string | null;
    companySize?: number | null;
    roleTitle: string;
    description: string;
    url?: string | null;
  }>,
): HiringSignalInput[] {
  return listings.map((l) => ({
    signalSource: 'yc_waas',
    companyName: l.companyName,
    companyDomain: l.companyDomain ?? extractDomainFromUrl(l.url),
    companyStage: l.batch ? `YC ${l.batch}` : 'YC Startup',
    companySize: l.companySize ?? 25,
    inferredRoles: [l.roleTitle, ...inferNextHires(l.batch, l.description)].slice(0, 3),
    title: `${l.companyName} — ${l.roleTitle}`,
    summary: l.description.slice(0, 400),
    sourceUrl: l.url ?? null,
    score: 85,
  }));
}

/**
 * Morning sweep: auto-archives expired hiring_signals and closes expired jobs (48h disposable TTL).
 */
export function sweepExpiredItems(db: Db, now = new Date()): { sweptSignals: number; sweptJobs: number } {
  const iso = now.toISOString();
  const sigInfo = db
    .prepare(
      `UPDATE hiring_signals
       SET status = 'ARCHIVED'
       WHERE status = 'ACTIVE' AND expires_at <= ?`,
    )
    .run(iso);

  const jobInfo = db
    .prepare(
      `UPDATE jobs
       SET status = 'CLOSED', closed_at = COALESCE(closed_at, ?)
       WHERE status = 'OPEN' AND expires_at IS NOT NULL AND expires_at <= ?`,
    )
    .run(iso, iso);

  return {
    sweptSignals: sigInfo.changes,
    sweptJobs: jobInfo.changes,
  };
}

export function insertHiringSignals(db: Db, inputs: HiringSignalInput[], now = new Date()): HiringSignalRecord[] {
  const discoveredAt = now.toISOString();
  const expiresAt = computeExpiresAt(now, SIGNAL_TTL_HOURS);
  const insert = db.prepare(`
    INSERT INTO hiring_signals (
      id, signal_source, company_name, company_domain, company_stage, company_size,
      inferred_roles_json, title, summary, source_url, score, status, discovered_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)
  `);

  const created: HiringSignalRecord[] = [];
  db.transaction(() => {
    for (const item of inputs) {
      // Skip duplicate active signal for same company + title
      const existing = db
        .prepare("SELECT id FROM hiring_signals WHERE company_name = ? AND title = ? AND status = 'ACTIVE'")
        .get(item.companyName, item.title);
      if (existing) continue;

      const sigId = id('sig');
      const inferredRoles = item.inferredRoles ?? [];
      const score = item.score ?? 80;
      insert.run(
        sigId,
        item.signalSource,
        item.companyName,
        item.companyDomain ?? null,
        item.companyStage ?? null,
        item.companySize ?? null,
        JSON.stringify(inferredRoles),
        item.title,
        item.summary,
        item.sourceUrl ?? null,
        score,
        discoveredAt,
        expiresAt,
      );
      created.push({
        id: sigId,
        signalSource: item.signalSource,
        companyName: item.companyName,
        companyDomain: item.companyDomain ?? null,
        companyStage: item.companyStage ?? null,
        companySize: item.companySize ?? null,
        inferredRoles,
        title: item.title,
        summary: item.summary,
        sourceUrl: item.sourceUrl ?? null,
        score,
        status: 'ACTIVE',
        discoveredAt,
        expiresAt,
      });
    }
  })();

  return created;
}

export function listHiringSignals(db: Db, options: { includeArchived?: boolean } = {}): HiringSignalRecord[] {
  const sql = options.includeArchived
    ? 'SELECT * FROM hiring_signals ORDER BY discovered_at DESC'
    : "SELECT * FROM hiring_signals WHERE status = 'ACTIVE' ORDER BY score DESC, discovered_at DESC";
  const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    signalSource: r.signal_source as SignalSource,
    companyName: String(r.company_name),
    companyDomain: (r.company_domain as string | null) ?? null,
    companyStage: (r.company_stage as string | null) ?? null,
    companySize: typeof r.company_size === 'number' ? r.company_size : null,
    inferredRoles: JSON.parse(String(r.inferred_roles_json ?? '[]')) as string[],
    title: String(r.title),
    summary: String(r.summary),
    sourceUrl: (r.source_url as string | null) ?? null,
    score: Number(r.score ?? 0),
    status: r.status as 'ACTIVE' | 'ARCHIVED' | 'CONVERTED',
    discoveredAt: String(r.discovered_at),
    expiresAt: String(r.expires_at),
  }));
}

export interface IngestSignalsOptions {
  now?: Date;
  fundingFeedContents?: string[];
  hnComments?: Array<{ id?: string | number; text: string; url?: string | null }>;
  ycListings?: Array<{
    companyName: string;
    companyDomain?: string | null;
    batch?: string | null;
    companySize?: number | null;
    roleTitle: string;
    description: string;
    url?: string | null;
  }>;
  fetchRemote?: boolean;
}

/**
 * Daily morning worker (`strike signals`): sweeps expired 48h items and ingests new non-ATS signals.
 */
export async function runSignalsIngestor(
  db: Db,
  options: IngestSignalsOptions = {},
): Promise<{
  sweptSignals: number;
  sweptJobs: number;
  ingestedCount: number;
  signals: HiringSignalRecord[];
}> {
  const now = options.now ?? new Date();
  const { sweptSignals, sweptJobs } = sweepExpiredItems(db, now);

  const collected: HiringSignalInput[] = [];

  for (const raw of options.fundingFeedContents ?? []) {
    collected.push(...parseFundingFeed(raw));
  }
  if (options.hnComments) {
    collected.push(...parseHnWhoIsHiring(options.hnComments));
  }
  if (options.ycListings) {
    collected.push(...parseYcWaasListings(options.ycListings));
  }

  if (options.fetchRemote) {
    const settings = getSettings(db);
    const feedUrls = Array.isArray(settings['signals.fundingFeeds'])
      ? (settings['signals.fundingFeeds'] as string[])
      : [];

    for (const url of feedUrls) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (res.ok) {
          collected.push(...parseFundingFeed(await res.text()));
        }
      } catch {
        /* ignore network errors on individual feeds */
      }
    }
  }

  const created = insertHiringSignals(db, collected, now);

  return {
    sweptSignals,
    sweptJobs,
    ingestedCount: created.length,
    signals: created,
  };
}
