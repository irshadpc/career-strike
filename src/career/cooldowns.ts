import type { Db } from '../store/db.js';

export const DEFAULT_COOLDOWN_DAYS = 30;
export const DEFAULT_DAILY_ATS_CAP = 25;
export const DEFAULT_DAILY_OUTREACH_CAP = 12;

export type TouchKind = 'application' | 'outreach';

export interface CooldownCheckResult {
  allowed: boolean;
  companyKey: string;
  reason: string | null;
  daysRemaining: number;
  lastTouchedAt: string | null;
}

export interface DailyTouchCounts {
  dateUtc: string;
  applicationsToday: number;
  outreachToday: number;
  atsCapRemaining: number;
  outreachCapRemaining: number;
}

export function normalizeCompanyKey(companyOrDomain: string): string {
  return companyOrDomain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/.*$/, '')
    .replace(/[^a-z0-9.-]+/g, '-');
}

function daysBetween(earlierIso: string, laterIso: string): number {
  const diffMs = Date.parse(laterIso) - Date.parse(earlierIso);
  return Math.max(0, diffMs / (1000 * 60 * 60 * 24));
}

/**
 * Checks whether a candidate can apply or send cold outreach to a company without
 * violating the per-company 30-day cooldown window.
 */
export function checkCompanyCooldown(
  db: Db,
  companyOrDomain: string,
  kind: TouchKind,
  nowIso: string = new Date().toISOString(),
  cooldownDays: number = DEFAULT_COOLDOWN_DAYS,
): CooldownCheckResult {
  const companyKey = normalizeCompanyKey(companyOrDomain);
  const row = db
    .prepare('SELECT last_applied_at, last_emailed_at FROM company_cooldowns WHERE company_key = ?')
    .get(companyKey) as { last_applied_at: string | null; last_emailed_at: string | null } | undefined;

  if (!row) {
    return { allowed: true, companyKey, reason: null, daysRemaining: 0, lastTouchedAt: null };
  }

  const lastTouchedAt = kind === 'application' ? row.last_applied_at : row.last_emailed_at;
  if (!lastTouchedAt) {
    return { allowed: true, companyKey, reason: null, daysRemaining: 0, lastTouchedAt: null };
  }

  const elapsed = daysBetween(lastTouchedAt, nowIso);
  if (elapsed < cooldownDays) {
    const daysRemaining = Math.ceil(cooldownDays - elapsed);
    return {
      allowed: false,
      companyKey,
      reason: `Cooldown active for ${companyKey}: ${kind} recorded ${Math.floor(elapsed)}d ago (wait ${daysRemaining}d).`,
      daysRemaining,
      lastTouchedAt,
    };
  }

  return { allowed: true, companyKey, reason: null, daysRemaining: 0, lastTouchedAt };
}

/**
 * Records a submission or outreach touch for a company, resetting the 30-day window.
 */
export function recordCompanyTouch(
  db: Db,
  companyOrDomain: string,
  kind: TouchKind,
  nowIso: string = new Date().toISOString(),
): void {
  const companyKey = normalizeCompanyKey(companyOrDomain);
  if (kind === 'application') {
    db.prepare(
      `INSERT INTO company_cooldowns (company_key, last_applied_at, application_count_30d, outreach_count_30d, updated_at)
       VALUES (?, ?, 1, 0, ?)
       ON CONFLICT(company_key) DO UPDATE SET
         last_applied_at = excluded.last_applied_at,
         application_count_30d = application_count_30d + 1,
         updated_at = excluded.updated_at`,
    ).run(companyKey, nowIso, nowIso);
  } else {
    db.prepare(
      `INSERT INTO company_cooldowns (company_key, last_emailed_at, application_count_30d, outreach_count_30d, updated_at)
       VALUES (?, ?, 0, 1, ?)
       ON CONFLICT(company_key) DO UPDATE SET
         last_emailed_at = excluded.last_emailed_at,
         outreach_count_30d = outreach_count_30d + 1,
         updated_at = excluded.updated_at`,
    ).run(companyKey, nowIso, nowIso);
  }
}

/**
 * Counts how many applications and outreach messages were sent today (UTC) and
 * returns remaining daily budget against DEFAULT_DAILY_ATS_CAP / DEFAULT_DAILY_OUTREACH_CAP.
 */
export function getDailyTouchCounts(
  db: Db,
  nowIso: string = new Date().toISOString(),
  atsCap: number = DEFAULT_DAILY_ATS_CAP,
  outreachCap: number = DEFAULT_DAILY_OUTREACH_CAP,
): DailyTouchCounts {
  const dateUtc = nowIso.slice(0, 10);
  const appsRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM application_events WHERE to_state = 'SUBMITTED' AND substr(at, 1, 10) = ?")
    .get(dateUtc) as { cnt: number };
  const outreachRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM outreach_drafts WHERE state = 'SENT_MANUALLY' AND substr(sent_at, 1, 10) = ?")
    .get(dateUtc) as { cnt: number };

  const applicationsToday = appsRow?.cnt ?? 0;
  const outreachToday = outreachRow?.cnt ?? 0;

  return {
    dateUtc,
    applicationsToday,
    outreachToday,
    atsCapRemaining: Math.max(0, atsCap - applicationsToday),
    outreachCapRemaining: Math.max(0, outreachCap - outreachToday),
  };
}
