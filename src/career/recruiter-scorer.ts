import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { appPaths } from '../core/paths.js';
import { redactPii } from '../core/pii-redactor.js';
import { skillsIn } from '../matching/skills.js';
import type { AtsAuditReport } from '../resume/types.js';
import type { Db } from '../store/db.js';
import { getSettings } from '../store/settings.js';
import { lintBullet } from './bullet-linter.js';
import { listMasterEntries, type MasterEntry } from './master-vault.js';
import { listFacts } from './profile.js';

export type RecruiterBand = 'Excellent' | 'Very Good' | 'Good' | 'Fair' | 'Needs Work' | 'Weak';

export interface FlaggedLine {
  original_quote: string;
  criterion: 'impact' | 'relevance' | 'title';
  why_it_hurts: string;
  truth_locked_fix: string;
}

export interface CriterionBreakdown {
  score: number;
  weight: number;
  weightedContribution: number;
  capApplied: number | null;
  deductions: string[];
  signals: string[];
}

export interface RecruiterCriteriaBreakdown {
  atsParseability: CriterionBreakdown;
  format: CriterionBreakdown;
  trustSignals: CriterionBreakdown;
  careerStory: CriterionBreakdown;
  impactQuality: CriterionBreakdown;
  titleAndLevel: CriterionBreakdown;
  relevance: CriterionBreakdown;
}

export interface RecruiterScoreReport {
  score: number;
  band: RecruiterBand;
  needsAttention: boolean;
  passed: boolean;
  criteria: RecruiterCriteriaBreakdown;
  flaggedLines: FlaggedLine[];
  impactMetricDensity: {
    metricBullets: number;
    totalBullets: number;
    ratio: number;
    cap: number;
  };
  redactedResumeText: string;
  tighteningApplied: boolean;
}

export interface ProfileExperienceItem {
  role: string;
  company: string;
  startDate?: string | null;
  endDate?: string | null;
  isCurrent?: boolean;
  durationMonths?: number;
  bullets?: string[];
  metrics?: Record<string, unknown>;
  verified?: boolean;
}

export interface ProfileEducationItem {
  qualification: string;
  institution?: string | null;
  year?: number | null;
}

export interface RecruiterProfileContext {
  fullName?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  linkedinUrl?: string | null;
  githubUrl?: string | null;
  portfolioUrl?: string | null;
  graduationYear?: number | null;
  currentCompUsd?: number | null;
  experience?: ProfileExperienceItem[];
  education?: ProfileEducationItem[];
  skills?: string[];
}

export interface SemanticReviewOutput {
  impactScore: number;
  titleScore: number;
  relevanceScore: number;
  flaggedLines: FlaggedLine[];
}

export type SemanticReviewerFn = (
  redactedResumeText: string,
  jdText: string,
  context: {
    jdTitle?: string;
    impactCap: number;
    profile: RecruiterProfileContext;
  },
) => Promise<SemanticReviewOutput> | SemanticReviewOutput;

export interface RecruiterScoreInput {
  resumeText: string;
  jdText: string;
  jdTitle?: string;
  profile?: RecruiterProfileContext;
  pageCount?: number;
  targetPages?: 1 | 2;
  multiColumnDetected?: boolean;
  atsReport?: AtsAuditReport | null;
  semanticReviewer?: SemanticReviewerFn;
}

const SemanticReviewOutputSchema = z.object({
  impactScore: z.number().min(0).max(100),
  titleScore: z.number().min(0).max(100),
  relevanceScore: z.number().min(0).max(100),
  flaggedLines: z
    .array(
      z.object({
        original_quote: z.string(),
        criterion: z.enum(['impact', 'relevance', 'title']),
        why_it_hurts: z.string(),
        truth_locked_fix: z.string(),
      }),
    )
    .default([]),
});

function clampScore(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function bandForScore(score: number): RecruiterBand {
  if (score >= 90) return 'Excellent';
  if (score >= 80) return 'Very Good';
  if (score >= 70) return 'Good';
  if (score >= 60) return 'Fair';
  if (score >= 50) return 'Needs Work';
  return 'Weak';
}

/**
 * Reads optional profile.json from CAREER_STRIKE_HOME or cwd if present, and merges with DB settings/facts/vault.
 */
export function loadProfileContext(db?: Db | null, profileJsonPath?: string): RecruiterProfileContext {
  const ctx: RecruiterProfileContext = {
    experience: [],
    education: [],
    skills: [],
  };

  const candidates = [
    profileJsonPath,
    path.join(appPaths().home, 'profile.json'),
    path.join(process.cwd(), 'profile.json'),
  ].filter((p): p is string => Boolean(p));

  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
        const identity = (raw.identity ?? {}) as Record<string, unknown>;
        const contact = (identity.contact ?? {}) as Record<string, unknown>;
        const salary = (raw.salary ?? {}) as Record<string, unknown>;

        if (typeof identity.fullName === 'string') ctx.fullName = identity.fullName;
        if (typeof contact.email === 'string') ctx.email = contact.email;
        if (typeof contact.phone === 'string') ctx.phone = contact.phone;
        if (typeof contact.address === 'string') ctx.address = contact.address;
        if (typeof contact.linkedin === 'string') ctx.linkedinUrl = contact.linkedin;
        if (typeof contact.github === 'string') ctx.githubUrl = contact.github;
        if (typeof contact.portfolio === 'string') ctx.portfolioUrl = contact.portfolio;

        const comp =
          typeof raw.current_comp === 'number'
            ? raw.current_comp
            : typeof raw.currentComp === 'number'
              ? raw.currentComp
              : typeof salary.current_comp === 'number'
                ? salary.current_comp
                : typeof salary.currentComp === 'number'
                  ? salary.currentComp
                  : null;
        if (comp !== null && Number.isFinite(comp)) ctx.currentCompUsd = comp;

        if (Array.isArray(raw.experience)) {
          ctx.experience = raw.experience.map((e) => {
            const item = e as Record<string, unknown>;
            return {
              role: String(item.role ?? item.title ?? ''),
              company: String(item.company ?? item.organization ?? ''),
              startDate: typeof item.startDate === 'string' ? item.startDate : null,
              endDate: typeof item.endDate === 'string' ? item.endDate : null,
              isCurrent: Boolean(item.isCurrent),
              durationMonths: typeof item.durationMonths === 'number' ? item.durationMonths : undefined,
              bullets: Array.isArray(item.bullets) ? item.bullets.map(String) : [],
              metrics:
                item.metrics && typeof item.metrics === 'object'
                  ? (item.metrics as Record<string, unknown>)
                  : undefined,
              verified: item.verified !== false,
            };
          });
        }

        if (Array.isArray(raw.education)) {
          ctx.education = raw.education.map((e) => {
            const item = e as Record<string, unknown>;
            const yr = typeof item.year === 'number' ? item.year : null;
            if (yr && (!ctx.graduationYear || yr > ctx.graduationYear)) ctx.graduationYear = yr;
            return {
              qualification: String(item.qualification ?? item.degree ?? ''),
              institution: typeof item.institution === 'string' ? item.institution : null,
              year: yr,
            };
          });
        }
        break;
      }
    } catch {
      /* ignore unreadable profile.json */
    }
  }

  if (db) {
    try {
      const settings = getSettings(db);
      if (!ctx.fullName && typeof settings['identity.fullName'] === 'string')
        ctx.fullName = settings['identity.fullName'];
      if (!ctx.email && typeof settings['identity.email'] === 'string') ctx.email = settings['identity.email'];
      if (!ctx.phone && typeof settings['identity.phone'] === 'string') ctx.phone = settings['identity.phone'];
      if (!ctx.linkedinUrl && typeof settings['candidate.linkedinUrl'] === 'string')
        ctx.linkedinUrl = settings['candidate.linkedinUrl'];
      if (!ctx.githubUrl && typeof settings['candidate.githubUrl'] === 'string')
        ctx.githubUrl = settings['candidate.githubUrl'];
      if (!ctx.portfolioUrl && typeof settings['candidate.portfolioUrl'] === 'string')
        ctx.portfolioUrl = settings['candidate.portfolioUrl'];
      if (ctx.currentCompUsd == null && typeof settings['candidate.currentCompUsd'] === 'number') {
        ctx.currentCompUsd = settings['candidate.currentCompUsd'];
      }

      const facts = listFacts(db, { approvedOnly: true });
      const skillNames = facts.filter((f) => f.kind === 'skill').map((f) => String(f.value.name));
      ctx.skills = [...new Set([...(ctx.skills ?? []), ...skillNames])];

      for (const f of facts) {
        if (f.kind === 'education') {
          const yr = typeof f.value.year === 'number' ? f.value.year : null;
          if (yr && (!ctx.graduationYear || yr > ctx.graduationYear)) ctx.graduationYear = yr;
          if ((ctx.education?.length ?? 0) === 0) {
            ctx.education?.push({
              qualification: String(f.value.qualification ?? ''),
              institution: typeof f.value.institution === 'string' ? f.value.institution : null,
              year: yr,
            });
          }
        }
      }

      const entries = listMasterEntries(db);
      if (entries.length > 0 && (ctx.experience?.length ?? 0) === 0) {
        ctx.experience = entries
          .filter((e) => e.entryType === 'experience')
          .map((e) => ({
            role: e.title,
            company: e.organization,
            startDate: e.startDate,
            endDate: e.endDate,
            isCurrent: e.isCurrent,
            bullets: e.bullets.map((b) => b.rawText),
            verified: true,
          }));
      }
      for (const e of entries) {
        if (e.entryType === 'education') {
          const yrMatch = (e.endDate ?? e.startDate ?? '').match(/\b(19|20)\d{2}\b/);
          const yr = yrMatch ? Number.parseInt(yrMatch[0], 10) : null;
          if (yr && (!ctx.graduationYear || yr > ctx.graduationYear)) ctx.graduationYear = yr;
        }
      }
    } catch {
      /* ignore if db tables aren't initialized */
    }
  }

  return ctx;
}

const MONTH_MAP: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

function parseYearMonth(raw: string | null | undefined, isCurrent = false): number | null {
  if (isCurrent) {
    const now = new Date();
    return now.getUTCFullYear() * 12 + now.getUTCMonth();
  }
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^(?:present|current|now)$/i.test(trimmed)) {
    const now = new Date();
    return now.getUTCFullYear() * 12 + now.getUTCMonth();
  }
  // YYYY-MM
  const iso = trimmed.match(/^((?:19|20)\d{2})-(\d{1,2})(?:-\d{1,2})?$/);
  if (iso) {
    return Number.parseInt(iso[1]!, 10) * 12 + Math.max(0, Math.min(11, Number.parseInt(iso[2]!, 10) - 1));
  }
  // MM/YYYY
  const slash = trimmed.match(/^(\d{1,2})\/((?:19|20)\d{2})$/);
  if (slash) {
    return Number.parseInt(slash[2]!, 10) * 12 + Math.max(0, Math.min(11, Number.parseInt(slash[1]!, 10) - 1));
  }
  // MMM YYYY or Month YYYY
  const mmm = trimmed.match(/^([A-Za-z]+)\s+((?:19|20)\d{2})$/);
  if (mmm) {
    const m = MONTH_MAP[mmm[1]!.toLowerCase()];
    if (m !== undefined) return Number.parseInt(mmm[2]!, 10) * 12 + m;
  }
  // Bare YYYY
  const yr = trimmed.match(/\b((?:19|20)\d{2})\b/);
  if (yr) {
    return Number.parseInt(yr[1]!, 10) * 12;
  }
  return null;
}

function normalizeCompany(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(inc|llc|ltd|corp|corporation|co|gmbh|plc|limited)\b\.?/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function extractSection(text: string, sectionNames: string[], stopNames: string[]): string {
  const lines = text.split(/\r?\n/);
  const startRe = new RegExp(`^\\s*(?:#+\\s*)?(?:${sectionNames.join('|')})\\b[:\\s]*$`, 'i');
  const stopRe = new RegExp(`^\\s*(?:#+\\s*)?(?:${stopNames.join('|')})\\b[:\\s]*$`, 'i');
  let inSection = false;
  const collected: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inSection) {
      if (startRe.test(trimmed)) {
        inSection = true;
      }
      continue;
    }
    if (stopRe.test(trimmed)) break;
    collected.push(line);
  }
  return collected.join('\n');
}

function extractExperienceBullets(resumeText: string, profile: RecruiterProfileContext): string[] {
  const expSection = extractSection(
    resumeText,
    ['experience', 'work experience', 'professional experience', 'employment'],
    ['education', 'skills', 'projects', 'certifications', 'languages', 'summary'],
  );
  const source = expSection.trim() ? expSection : resumeText;
  const lines = source.split(/\r?\n/);
  const bullets = lines
    .map((l) => l.trim())
    .filter((l) => /^[•\-*▪]\s+/.test(l))
    .map((l) => l.replace(/^[•\-*▪]\s+/, '').trim())
    .filter(Boolean);

  if (bullets.length > 0) return bullets;
  if (profile.experience && profile.experience.length > 0) {
    return profile.experience.flatMap((e) => e.bullets ?? []).filter(Boolean);
  }
  return [];
}

const METRIC_PATTERN =
  /(\d+(?:\.\d+)?%|\$\d+[\d,.]*[kmb]?|\d+x\b|\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds|min|hrs|hours|days|rps|qps|tps|users|customers|requests|reqs|mb|gb|tb|pb|k|m|b)\b|(?:from\s+\d+[\w.%]*\s+to\s+\d+[\w.%]*)|(?:reduced|increased|improved|grew|saved|cut|boosted|accelerated|decreased|lowered)\b[^.\n]{0,45}\b\d+)/i;

const KNOWN_SYSTEMS_PATTERN =
  /\b(aws|gcp|azure|kubernetes|k8s|docker|terraform|postgresql|postgres|mysql|redis|kafka|rabbitmq|elasticsearch|dynamodb|mongodb|graphql|grpc|react|next\.js|node\.js|typescript|python|golang|rust|spark|airflow|snowflake|bigquery|datadog|prometheus|grafana|nginx|envoy|stripe|cloudflare)\b/gi;

const MULTI_SLASH_TITLE_ALLOWLIST = new Set(['ci/cd', 'ui/ux', 'ml/ai', 'ai/ml', 'r&d', 'n/a', 'b2b/b2c', 'i/o']);

function hasMultiSlashTitle(headline: string): boolean {
  // Ignore URLs
  const withoutUrls = headline.replace(/https?:\/\/\S+/gi, '');
  const matches =
    withoutUrls.match(/[A-Za-z][A-Za-z0-9\s&-]{1,24}\/[A-Za-z0-9\s&-]{1,24}(?:\/[A-Za-z0-9\s&-]{1,24})*/g) ?? [];
  for (const m of matches) {
    if (MULTI_SLASH_TITLE_ALLOWLIST.has(m.toLowerCase().trim())) continue;
    // Contains at least 1 slash separating distinct role/function words
    const parts = m
      .split('/')
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length >= 2 && parts.some((p) => p.length >= 2)) {
      return true;
    }
  }
  return false;
}

/**
 * 1. Deterministic Pre-Scorer & Hard Caps (Zero LLM)
 */
export function evaluateDeterministicCriteria(input: RecruiterScoreInput): {
  atsParseability: CriterionBreakdown;
  format: CriterionBreakdown;
  trustSignals: CriterionBreakdown;
  careerStory: CriterionBreakdown;
  impactMetricDensity: {
    metricBullets: number;
    totalBullets: number;
    ratio: number;
    cap: number;
  };
} {
  const text = input.resumeText;
  const profile = input.profile ?? {};
  const targetPages = input.targetPages ?? 1;
  const pageCount = input.pageCount ?? 1;

  // --- 1. ATS Parseability (10%) ---
  let atsScore = 100;
  const atsDeductions: string[] = [];
  const atsSignals: string[] = [];

  const hasEmail = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(text);
  if (hasEmail) atsSignals.push('Email present');
  else {
    atsScore -= 20;
    atsDeductions.push('Missing email (-20)');
  }

  const hasPhone = /(?:\+?\d[\d\s().-]{6,}\d)/.test(text);
  if (hasPhone) atsSignals.push('Phone present');
  else {
    atsScore -= 20;
    atsDeductions.push('Missing phone in main body (-20)');
  }

  const hasExperienceHeader = /\b(?:work\s+|professional\s+)?experience\b/i.test(text);
  if (hasExperienceHeader) atsSignals.push('Standard Experience header');
  else {
    atsScore -= 20;
    atsDeductions.push('Missing standard "Experience" header (-20)');
  }

  const hasEducationHeader = /\beducation\b/i.test(text);
  if (hasEducationHeader) atsSignals.push('Standard Education header');
  else {
    atsScore -= 20;
    atsDeductions.push('Missing standard "Education" header (-20)');
  }

  const atsReportMultiCol = Boolean(
    input.atsReport?.checks?.some(
      (c) => (c.id === 'reading_order_parity' || c.id === 'docx_layout') && c.status === 'fail',
    ),
  );
  const multiColumn = Boolean(input.multiColumnDetected || atsReportMultiCol);
  if (multiColumn) {
    atsScore -= 20;
    atsDeductions.push('Multi-column or table layout detected by ATS X-Ray (-20)');
  } else {
    atsSignals.push('Single-column linear layout');
  }

  // Check undated roles
  const expSection = extractSection(
    text,
    ['experience', 'work experience', 'professional experience', 'employment'],
    ['education', 'skills', 'projects', 'certifications', 'languages', 'summary'],
  );
  const hasAnyDateInExp = /\b(?:19|20)\d{2}\b/.test(expSection || text);
  const hasUndatedProfileRole = (profile.experience ?? []).some((r) => !r.startDate && !r.durationMonths);
  if (!hasAnyDateInExp || hasUndatedProfileRole) {
    atsScore -= 20;
    atsDeductions.push('Undated roles detected (-20)');
  } else {
    atsSignals.push('All roles dated');
  }

  // --- 2. Format (10%) ---
  let formatScore = 100;
  let formatCap: number | null = null;
  const formatDeductions: string[] = [];
  const formatSignals: string[] = [];

  if (pageCount > targetPages) {
    formatScore -= 20;
    formatCap = 70;
    formatDeductions.push(`Page count (${pageCount}) exceeds ${targetPages}-page target (cap 70)`);
  } else {
    formatSignals.push(`${pageCount} page(s) within ${targetPages}-page target`);
  }

  // Date format consistency check
  const dateFormatsFound = new Set<string>();
  if (/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\s+(?:19|20)\d{2}\b/i.test(text)) {
    dateFormatsFound.add('MMM_YYYY');
  }
  if (/\b\d{1,2}\/(?:19|20)\d{2}\b/.test(text)) {
    dateFormatsFound.add('MM_SLASH_YYYY');
  }
  if (/\b(?:19|20)\d{2}-\d{2}\b/.test(text)) {
    dateFormatsFound.add('ISO_YYYY_MM');
  }
  if (
    /\b(?:January|February|March|April|June|July|August|September|October|November|December)\s+(?:19|20)\d{2}\b/i.test(
      text,
    )
  ) {
    dateFormatsFound.add('FULL_MONTH_YYYY');
  }

  if (dateFormatsFound.size > 1) {
    formatScore -= 15;
    formatDeductions.push(`Inconsistent date formats mixed (${[...dateFormatsFound].join(', ')}) (-15)`);
  } else {
    formatSignals.push('Consistent date formatting');
  }

  // Bullet length (>3 lines ~ >260 chars)
  const rawLines = text.split(/\r?\n/);
  const bulletLines = rawLines.map((l) => l.trim()).filter((l) => /^[•\-*▪]\s+/.test(l));
  const longBullets = bulletLines.filter((b) => b.length > 260);
  if (longBullets.length > 0) {
    const penalty = Math.min(20, longBullets.length * 10);
    formatScore -= penalty;
    formatDeductions.push(`${longBullets.length} bullet(s) exceed 3 lines (-${penalty})`);
  } else if (bulletLines.length > 0) {
    formatSignals.push('All bullets concise (≤3 lines)');
  }

  // Orphan / cut-off lines
  const hasCutoffLine = rawLines.some((l) => {
    const t = l.trim();
    if (!t) return false;
    return /[a-z]-\s*$/.test(t) || /\.{3}\s*$/.test(t);
  });
  if (hasCutoffLine) {
    formatScore -= 15;
    formatCap = formatCap === null ? 80 : Math.min(formatCap, 80);
    formatDeductions.push('Orphan or cut-off line detected (cap 80)');
  }

  if (formatCap !== null) formatScore = Math.min(formatScore, formatCap);

  // --- 3. Trust Signals (10%) ---
  let trustScore = 100;
  let trustCap: number | null = null;
  const trustDeductions: string[] = [];
  const trustSignals: string[] = [];

  const hasLinkedIn = /(?:https?:\/\/)?(?:www\.)?linkedin\.com\/in\/[a-z0-9_-]+/i.test(text);
  const hasGithubOrPortfolio =
    /(?:https?:\/\/)?(?:www\.)?github\.com\/[a-z0-9_-]+/i.test(text) ||
    Boolean(profile.githubUrl || profile.portfolioUrl) ||
    /(?:https?:\/\/(?!(?:www\.)?linkedin\.com)[^\s]+)/i.test(text);

  const eduSection = extractSection(
    text,
    ['education', 'academic'],
    ['experience', 'skills', 'projects', 'certifications', 'languages'],
  );
  const hasGradYear =
    /\b(?:19|20)\d{2}\b/.test(eduSection) ||
    Boolean(profile.graduationYear) ||
    (profile.education ?? []).some((e) => Boolean(e.year));

  const systemMatches = text.match(KNOWN_SYSTEMS_PATTERN) ?? [];
  const hasNamedSystems = systemMatches.length > 0;

  if (hasLinkedIn) trustSignals.push('LinkedIn URL verified');
  else {
    trustScore -= 25;
    trustDeductions.push('Missing LinkedIn URL (-25)');
  }

  if (hasGithubOrPortfolio) trustSignals.push('GitHub/portfolio URL present');
  else {
    trustScore -= 15;
    trustDeductions.push('Missing GitHub/portfolio URL (-15)');
  }

  if (hasGradYear) trustSignals.push('Graduation year present');
  else {
    trustScore -= 20;
    trustDeductions.push('Missing graduation year (-20)');
  }

  if (hasNamedSystems)
    trustSignals.push(
      `Named production systems (${[...new Set(systemMatches.map((s) => s.toLowerCase()))].slice(0, 4).join(', ')})`,
    );
  else {
    trustScore -= 15;
    trustDeductions.push('No named production systems/platforms (-15)');
  }

  if (!hasLinkedIn && !hasGradYear) {
    trustCap = 45;
    trustDeductions.push('Hard cap 45: Missing both LinkedIn and graduation year');
  } else if (!hasLinkedIn) {
    trustCap = 70;
    trustDeductions.push('Hard cap 70: Missing LinkedIn URL');
  }
  if (trustCap !== null) trustScore = Math.min(trustScore, trustCap);

  // --- 4. Career Story (20%) ---
  let careerScore = 100;
  let careerCap: number | null = null;
  const careerDeductions: string[] = [];
  const careerSignals: string[] = [];

  interface Stint {
    companyNorm: string;
    companyDisplay: string;
    startMonth: number;
    endMonth: number;
  }

  const rawRoles = (profile.experience ?? [])
    .map((e) => {
      const start = parseYearMonth(e.startDate, false);
      const end = parseYearMonth(e.endDate, Boolean(e.isCurrent));
      if (start !== null && end !== null) {
        return { company: e.company, startMonth: start, endMonth: Math.max(start, end) };
      }
      if (typeof e.durationMonths === 'number' && e.durationMonths > 0) {
        const now = new Date();
        const endM = now.getUTCFullYear() * 12 + now.getUTCMonth();
        return { company: e.company, startMonth: endM - e.durationMonths, endMonth: endM };
      }
      return null;
    })
    .filter((r): r is { company: string; startMonth: number; endMonth: number } => r !== null);

  // Sort most recent first, then group consecutive roles at same company into a single stint
  rawRoles.sort((a, b) => b.endMonth - a.endMonth);
  const stints: Stint[] = [];
  for (const r of rawRoles) {
    const norm = normalizeCompany(r.company);
    const prev = stints.at(-1);
    if (prev && norm && prev.companyNorm === norm) {
      prev.startMonth = Math.min(prev.startMonth, r.startMonth);
      prev.endMonth = Math.max(prev.endMonth, r.endMonth);
    } else {
      stints.push({
        companyNorm: norm,
        companyDisplay: r.company,
        startMonth: r.startMonth,
        endMonth: r.endMonth,
      });
    }
  }

  if (stints.length > 0) {
    careerSignals.push(`${stints.length} distinct employer stint(s)`);
    // Check gaps > 6 months between consecutive stints
    let maxGap = 0;
    for (let i = 0; i < stints.length - 1; i++) {
      const newer = stints[i]!;
      const older = stints[i + 1]!;
      const gap = newer.startMonth - older.endMonth;
      if (gap > maxGap) maxGap = gap;
    }
    if (maxGap > 6) {
      careerScore -= 25;
      careerCap = 70;
      careerDeductions.push(`Unexplained career gap of ${maxGap} months (>6 months, cap 70)`);
    }

    // Check 3+ distinct employers with tenure < 12 months
    const shortStints = stints.filter((s) => s.endMonth - s.startMonth < 12);
    if (shortStints.length >= 3) {
      careerScore -= 25;
      careerCap = careerCap === null ? 70 : Math.min(careerCap, 70);
      careerDeductions.push(`${shortStints.length} distinct employers with tenure <12 months (cap 70)`);
    }
  } else {
    careerSignals.push('Role dates parsed from resume text');
  }

  if (careerCap !== null) careerScore = Math.min(careerScore, careerCap);

  // --- 5. Impact Metric Density (20% cap check) ---
  const expBullets = extractExperienceBullets(text, profile);
  const totalBullets = expBullets.length;
  const metricBullets = expBullets.filter((b) => METRIC_PATTERN.test(b)).length;
  const ratio = totalBullets > 0 ? metricBullets / totalBullets : 0;

  let impactCap = 100;
  if (totalBullets === 0) impactCap = 50;
  else if (ratio < 0.25) impactCap = 65;

  const finalAts = clampScore(atsScore);
  const finalFormat = clampScore(formatScore);
  const finalTrust = clampScore(trustScore);
  const finalCareer = clampScore(careerScore);

  return {
    atsParseability: {
      score: finalAts,
      weight: 0.1,
      weightedContribution: Math.round(finalAts * 0.1 * 10) / 10,
      capApplied: null,
      deductions: atsDeductions,
      signals: atsSignals,
    },
    format: {
      score: finalFormat,
      weight: 0.1,
      weightedContribution: Math.round(finalFormat * 0.1 * 10) / 10,
      capApplied: formatCap,
      deductions: formatDeductions,
      signals: formatSignals,
    },
    trustSignals: {
      score: finalTrust,
      weight: 0.1,
      weightedContribution: Math.round(finalTrust * 0.1 * 10) / 10,
      capApplied: trustCap,
      deductions: trustDeductions,
      signals: trustSignals,
    },
    careerStory: {
      score: finalCareer,
      weight: 0.2,
      weightedContribution: Math.round(finalCareer * 0.2 * 10) / 10,
      capApplied: careerCap,
      deductions: careerDeductions,
      signals: careerSignals,
    },
    impactMetricDensity: {
      metricBullets,
      totalBullets,
      ratio: Math.round(ratio * 1000) / 1000,
      cap: impactCap,
    },
  };
}

function findVerifiedMetricFix(bullet: string, profile: RecruiterProfileContext): string {
  const bulletWords = new Set(bullet.toLowerCase().match(/[a-z]{4,}/g) ?? []);
  for (const exp of profile.experience ?? []) {
    for (const candidate of exp.bullets ?? []) {
      if (METRIC_PATTERN.test(candidate)) {
        const overlap = (candidate.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => bulletWords.has(w)).length;
        if (overlap >= 2) {
          return candidate;
        }
      }
    }
  }
  return `${bullet.replace(/\.$/, '')}, achieving [ADD METRIC].`;
}

/**
 * Built-in local-first semantic reviewer (runs on PII-redacted text).
 * Used by default when no external LLM callback is supplied.
 */
export function defaultSemanticReviewer(
  redactedResumeText: string,
  jdText: string,
  context: { jdTitle?: string; impactCap: number; profile: RecruiterProfileContext },
): SemanticReviewOutput {
  const flaggedLines: FlaggedLine[] = [];
  const lines = redactedResumeText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // 1. Impact Quality
  const expBullets = extractExperienceBullets(redactedResumeText, context.profile);
  let rawImpact = 55;
  if (expBullets.length > 0) {
    let sum = 0;
    for (const b of expBullets) {
      const lint = lintBullet(b);
      sum += lint.xyzScore;
      const hasMetric = METRIC_PATTERN.test(b);
      if (!hasMetric || lint.xyzScore < 65) {
        flaggedLines.push({
          original_quote: b,
          criterion: 'impact',
          why_it_hurts: !hasMetric
            ? 'Bullet lacks a concrete metric, percentage, scale, or before/after delta.'
            : (lint.warnings[0] ?? 'Bullet uses weak or passive phrasing.'),
          truth_locked_fix: findVerifiedMetricFix(b, context.profile),
        });
      }
    }
    rawImpact = Math.round(sum / expBullets.length);
  } else {
    flaggedLines.push({
      original_quote: lines[0] ?? 'Experience section',
      criterion: 'impact',
      why_it_hurts: 'No Experience bullet points found to demonstrate measurable impact.',
      truth_locked_fix: 'Add 3-5 verified Experience bullets with [ADD METRIC] outcomes.',
    });
  }

  // 2. Title & Level
  const headlineCandidates = lines.slice(0, 5).filter((l) => !/\{\{(EMAIL|PHONE|ADDRESS)\}\}/.test(l));
  const headlineLine = headlineCandidates[1] ?? headlineCandidates[0] ?? '';
  let titleScore = 85;
  if (hasMultiSlashTitle(headlineLine)) {
    titleScore = 60;
    const singleTarget = context.jdTitle?.trim() || 'Target Role Title';
    flaggedLines.push({
      original_quote: headlineLine,
      criterion: 'title',
      why_it_hurts: 'Headline lists multiple slash-separated functions, diluting role clarity for recruiters.',
      truth_locked_fix: singleTarget,
    });
  } else if (context.jdTitle) {
    const jdTitleWords = context.jdTitle
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 2);
    const resumeHeadLower = lines.slice(0, 8).join(' ').toLowerCase();
    const matchedTitleWords = jdTitleWords.filter((w) => resumeHeadLower.includes(w));
    const titleMatchRatio = jdTitleWords.length > 0 ? matchedTitleWords.length / jdTitleWords.length : 1;
    titleScore = Math.round(60 + titleMatchRatio * 40);
    if (titleMatchRatio < 0.5 && headlineLine) {
      flaggedLines.push({
        original_quote: headlineLine,
        criterion: 'title',
        why_it_hurts: `Headline does not clearly mirror target JD title "${context.jdTitle}".`,
        truth_locked_fix: `${context.jdTitle}`,
      });
    }
  }

  // 3. Relevance (JD vocabulary alignment + top-third of page 1 placement)
  const jdSkills = skillsIn(jdText);
  const resumeSkills = new Set(skillsIn(redactedResumeText).map((s) => s.toLowerCase()));
  const jdKeywords = (jdText.toLowerCase().match(/\b[a-z][a-z0-9+#.-]{3,}\b/g) ?? []).slice(0, 60);
  const resumeLower = redactedResumeText.toLowerCase();

  let skillScore = 80;
  if (jdSkills.length > 0) {
    const hits = jdSkills.filter((s) => resumeSkills.has(s.toLowerCase())).length;
    skillScore = Math.round((hits / jdSkills.length) * 100);
  } else if (jdKeywords.length > 0) {
    const hits = jdKeywords.filter((k) => resumeLower.includes(k)).length;
    skillScore = Math.min(100, Math.round((hits / Math.min(20, jdKeywords.length)) * 100));
  }

  const topThirdLength = Math.max(120, Math.floor(redactedResumeText.length / 3));
  const topThirdText = redactedResumeText.slice(0, topThirdLength).toLowerCase();
  const topThirdHits = jdSkills.filter((s) => topThirdText.includes(s.toLowerCase())).length;
  const topThirdScore =
    jdSkills.length > 0 ? Math.min(100, Math.round((topThirdHits / Math.min(5, jdSkills.length)) * 100)) : 80;

  const relevanceScore = clampScore(skillScore * 0.65 + topThirdScore * 0.35);
  if (topThirdScore < 50 && jdSkills.length > 0) {
    const anchorQuote = lines.find((l) => l.length > 20) ?? lines[0] ?? 'Top section';
    flaggedLines.push({
      original_quote: anchorQuote,
      criterion: 'relevance',
      why_it_hurts: 'Top third of page 1 lacks key target JD skills and most relevant experience.',
      truth_locked_fix: `Move verified ${jdSkills.slice(0, 3).join(', ')} experience into the top third of page 1.`,
    });
  }

  return {
    impactScore: clampScore(rawImpact),
    titleScore: clampScore(titleScore),
    relevanceScore,
    flaggedLines: flaggedLines.slice(0, 8),
  };
}

/**
 * Runs deterministic pre-scoring + hard caps + PII-redacted semantic review.
 */
export async function scoreResume(input: RecruiterScoreInput): Promise<RecruiterScoreReport> {
  const profile = input.profile ?? {};
  const det = evaluateDeterministicCriteria(input);

  const redactedResumeText = redactPii(input.resumeText, {
    email: profile.email,
    phone: profile.phone,
    address: profile.address,
  });

  const reviewer = input.semanticReviewer ?? defaultSemanticReviewer;
  const rawSemantic = await reviewer(redactedResumeText, input.jdText, {
    jdTitle: input.jdTitle,
    impactCap: det.impactMetricDensity.cap,
    profile,
  });
  const semantic = SemanticReviewOutputSchema.parse(rawSemantic);

  // Enforce deterministic hard caps even when an external LLM reviewer is used
  const impactCapped = Math.min(clampScore(semantic.impactScore), det.impactMetricDensity.cap);
  const headlineLines = redactedResumeText.split(/\r?\n/).slice(0, 5).join(' ');
  const titleSlashCap = hasMultiSlashTitle(headlineLines) ? 60 : null;
  const titleCapped =
    titleSlashCap !== null ? Math.min(clampScore(semantic.titleScore), titleSlashCap) : clampScore(semantic.titleScore);
  const relevanceScore = clampScore(semantic.relevanceScore);

  const impactQuality: CriterionBreakdown = {
    score: impactCapped,
    weight: 0.2,
    weightedContribution: Math.round(impactCapped * 0.2 * 10) / 10,
    capApplied: det.impactMetricDensity.cap < 100 ? det.impactMetricDensity.cap : null,
    deductions:
      det.impactMetricDensity.cap < 100
        ? [
            `Impact metric density ${Math.round(det.impactMetricDensity.ratio * 100)}% (${det.impactMetricDensity.metricBullets}/${det.impactMetricDensity.totalBullets} bullets) caps Impact at ${det.impactMetricDensity.cap}`,
          ]
        : [],
    signals:
      det.impactMetricDensity.metricBullets > 0
        ? [
            `${det.impactMetricDensity.metricBullets}/${det.impactMetricDensity.totalBullets} bullets contain concrete metrics`,
          ]
        : [],
  };

  const titleAndLevel: CriterionBreakdown = {
    score: titleCapped,
    weight: 0.15,
    weightedContribution: Math.round(titleCapped * 0.15 * 10) / 10,
    capApplied: titleSlashCap,
    deductions: titleSlashCap !== null ? ['Multiple slash-separated functions in headline (cap 60)'] : [],
    signals: titleSlashCap === null ? ['Focused single-target headline'] : [],
  };

  const relevance: CriterionBreakdown = {
    score: relevanceScore,
    weight: 0.15,
    weightedContribution: Math.round(relevanceScore * 0.15 * 10) / 10,
    capApplied: null,
    deductions: relevanceScore < 70 ? ['Low JD keyword alignment or relevant experience buried below top third'] : [],
    signals: relevanceScore >= 70 ? ['Strong JD vocabulary & top-third alignment'] : [],
  };

  const totalScore = clampScore(
    det.atsParseability.score * 0.1 +
      det.format.score * 0.1 +
      det.trustSignals.score * 0.1 +
      det.careerStory.score * 0.2 +
      impactQuality.score * 0.2 +
      titleAndLevel.score * 0.15 +
      relevance.score * 0.15,
  );

  return {
    score: totalScore,
    band: bandForScore(totalScore),
    needsAttention: totalScore < 80,
    passed: totalScore >= 80,
    criteria: {
      atsParseability: det.atsParseability,
      format: det.format,
      trustSignals: det.trustSignals,
      careerStory: det.careerStory,
      impactQuality,
      titleAndLevel,
      relevance,
    },
    flaggedLines: semantic.flaggedLines,
    impactMetricDensity: det.impactMetricDensity,
    redactedResumeText,
    tighteningApplied: false,
  };
}

/**
 * Runs 1 automated truth-locked tightening pass on resume text using flaggedLines & verified profile facts.
 * Never fabricates numbers; only promotes verified profile bullets or cleans up slash-separated headlines & long bullets.
 */
export function tightenResumeText(
  resumeText: string,
  flaggedLines: FlaggedLine[],
  profile: RecruiterProfileContext,
  jdTitle?: string,
): string {
  let out = resumeText;

  for (const flag of flaggedLines) {
    if (!flag.original_quote || !out.includes(flag.original_quote)) continue;
    if (flag.criterion === 'title') {
      const replacement = jdTitle?.trim() || flag.truth_locked_fix;
      if (replacement && !replacement.includes('[ADD')) {
        out = out.replace(flag.original_quote, replacement);
      }
    } else if (flag.criterion === 'impact') {
      // Only auto-replace if truth_locked_fix is a verified profile bullet (no [ADD METRIC] placeholder)
      if (flag.truth_locked_fix && !flag.truth_locked_fix.includes('[ADD METRIC]')) {
        out = out.replace(flag.original_quote, flag.truth_locked_fix);
      }
    }
  }

  // Also ensure verified high-metric bullets from profile appear if current bullets lack metrics
  const verifiedMetricBullets = (profile.experience ?? [])
    .filter((e) => e.verified !== false)
    .flatMap((e) => e.bullets ?? [])
    .filter((b) => METRIC_PATTERN.test(b));

  if (verifiedMetricBullets.length > 0 && !METRIC_PATTERN.test(out)) {
    out = `${out.trim()}\n• ${verifiedMetricBullets[0]}`;
  }

  return out;
}

/**
 * Formats a Master Vault / ResolvedResumeContent structure into plain text for recruiter scoring.
 */
export function renderStructuredResumeText(input: {
  fullName?: string | null;
  headline?: string | null;
  email?: string | null;
  phone?: string | null;
  location?: string | null;
  links?: string[];
  summary?: string | null;
  entries: Array<{
    entryType: string;
    organization: string;
    title: string;
    startDate?: string | null;
    endDate?: string | null;
    isCurrent?: boolean;
    bullets: Array<{ text: string }>;
  }>;
  skills?: string[];
}): string {
  const lines: string[] = [];
  if (input.fullName) lines.push(input.fullName);
  if (input.headline) lines.push(input.headline);
  const contact = [input.email, input.phone, input.location, ...(input.links ?? [])].filter(Boolean).join(' | ');
  if (contact) lines.push(contact);
  if (input.summary) {
    lines.push('', 'SUMMARY', input.summary);
  }

  const exp = input.entries.filter((e) => e.entryType === 'experience');
  if (exp.length > 0) {
    lines.push('', 'EXPERIENCE');
    for (const e of exp) {
      const dates = [e.startDate, e.isCurrent ? 'Present' : e.endDate].filter(Boolean).join(' - ');
      lines.push(`${e.title} — ${e.organization}${dates ? ` (${dates})` : ''}`);
      for (const b of e.bullets) {
        lines.push(`• ${b.text}`);
      }
    }
  }

  const edu = input.entries.filter((e) => e.entryType === 'education');
  if (edu.length > 0) {
    lines.push('', 'EDUCATION');
    for (const e of edu) {
      const dates = [e.startDate, e.endDate].filter(Boolean).join(' - ');
      lines.push(`${e.title} — ${e.organization}${dates ? ` (${dates})` : ''}`);
    }
  }

  if (input.skills && input.skills.length > 0) {
    lines.push('', 'SKILLS', input.skills.join(', '));
  }

  return lines.join('\n');
}

/**
 * Runs scoreResume, and if score < 80, runs 1 automated tightening pass and re-scores.
 */
export async function scoreAndGateResume(input: RecruiterScoreInput): Promise<{
  report: RecruiterScoreReport;
  tightenedText: string | null;
}> {
  const initial = await scoreResume(input);
  if (initial.score >= 80) {
    return { report: initial, tightenedText: null };
  }

  const tightenedText = tightenResumeText(input.resumeText, initial.flaggedLines, input.profile ?? {}, input.jdTitle);

  const reScored = await scoreResume({
    ...input,
    resumeText: tightenedText,
  });

  return {
    report: {
      ...reScored,
      tighteningApplied: true,
    },
    tightenedText,
  };
}

/**
 * Persists recruiter_score, criteria_breakdown_json, flagged_lines_json, and recruiter_needs_attention
 * onto the applications table.
 */
export function saveApplicationRecruiterScore(db: Db, applicationId: string, report: RecruiterScoreReport): void {
  db.prepare(
    `UPDATE applications
     SET recruiter_score = ?,
         recruiter_band = ?,
         criteria_breakdown_json = ?,
         flagged_lines_json = ?,
         recruiter_needs_attention = ?
     WHERE id = ?`,
  ).run(
    report.score,
    report.band,
    JSON.stringify(report.criteria),
    JSON.stringify(report.flaggedLines),
    report.needsAttention ? 1 : 0,
    applicationId,
  );
}

/**
 * Helper to score an application's tailored resume variant (or Master Vault) against its target job.
 */
export async function scoreApplicationResume(
  db: Db,
  applicationId: string,
  options: { resumeText?: string; targetPages?: 1 | 2; semanticReviewer?: SemanticReviewerFn } = {},
): Promise<RecruiterScoreReport | null> {
  const row = db
    .prepare(
      `SELECT a.id, a.job_id, j.title, j.employer, j.description_text AS descriptionText
       FROM applications a
       JOIN jobs j ON j.id = a.job_id
       WHERE a.id = ?`,
    )
    .get(applicationId) as
    | { id: string; job_id: string; title: string; employer: string; descriptionText: string }
    | undefined;
  if (!row) return null;

  const profile = loadProfileContext(db);
  let resumeText = options.resumeText;
  if (!resumeText) {
    const entries: MasterEntry[] = listMasterEntries(db);
    const settings = getSettings(db);
    resumeText = renderStructuredResumeText({
      fullName: profile.fullName,
      headline: row.title,
      email: profile.email,
      phone: profile.phone,
      location: typeof settings['candidate.country'] === 'string' ? settings['candidate.country'] : null,
      links: [profile.linkedinUrl, profile.githubUrl, profile.portfolioUrl].filter((v): v is string => Boolean(v)),
      summary: typeof settings['identity.summary'] === 'string' ? settings['identity.summary'] : null,
      entries: entries.map((e) => ({
        entryType: e.entryType,
        organization: e.organization,
        title: e.title,
        startDate: e.startDate,
        endDate: e.endDate,
        isCurrent: e.isCurrent,
        bullets: e.bullets.map((b) => ({ text: b.rawText })),
      })),
      skills: profile.skills,
    });
  }

  const { report } = await scoreAndGateResume({
    resumeText,
    jdText: [row.title, row.employer, row.descriptionText].filter(Boolean).join('\n'),
    jdTitle: row.title,
    profile,
    targetPages: options.targetPages ?? 1,
    semanticReviewer: options.semanticReviewer,
  });

  saveApplicationRecruiterScore(db, applicationId, report);
  return report;
}
