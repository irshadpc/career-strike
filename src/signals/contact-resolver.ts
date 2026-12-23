import dns from 'node:dns/promises';

export type DecisionMakerTier = 'founder_cto' | 'eng_manager_head' | 'hiring_manager_recruiter';

export interface ResolvedDecisionMaker {
  tier: DecisionMakerTier;
  targetTitles: string[];
  companyDomain: string;
  targetRole: string;
}

export interface EmailPermutationCandidate {
  email: string;
  pattern: string;
  mxValid: boolean;
  mailboxVerified: boolean;
}

const SHARED_INBOX_LOCAL_PARTS = new Set([
  'careers',
  'jobs',
  'info',
  'hello',
  'hr',
  'recruiting',
  'talent',
  'support',
  'contact',
  'team',
  'admin',
  'noreply',
  'no-reply',
]);

/**
 * Hard rule: reject shared/role inboxes (careers@, jobs@, info@, hello@, hr@, etc.).
 */
export function isSharedRoleInbox(email: string): boolean {
  const local = email.trim().toLowerCase().split('@')[0] ?? '';
  return SHARED_INBOX_LOCAL_PARTS.has(local);
}

/**
 * Resolves the target decision-maker tier based on company headcount and role.
 * - < 50 employees: Founder / CTO
 * - 50-500 employees: Engineering Manager / Head of Engineering
 * - 500+ employees: Team Hiring Manager -> Technical Recruiter
 */
export function resolveDecisionMakerTier(
  companySize: number | null | undefined,
  companyDomain: string,
  targetRole: string,
): ResolvedDecisionMaker {
  const size = typeof companySize === 'number' && Number.isFinite(companySize) ? companySize : 25;
  const cleanDomain = companyDomain
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .split('/')[0]!
    .toLowerCase();

  if (size < 50) {
    return {
      tier: 'founder_cto',
      targetTitles: ['Founder', 'CTO', 'Co-Founder'],
      companyDomain: cleanDomain,
      targetRole,
    };
  }
  if (size <= 500) {
    return {
      tier: 'eng_manager_head',
      targetTitles: ['Engineering Manager', 'Head of Engineering', 'VP of Engineering'],
      companyDomain: cleanDomain,
      targetRole,
    };
  }
  return {
    tier: 'hiring_manager_recruiter',
    targetTitles: ['Team Hiring Manager', 'Technical Recruiter'],
    companyDomain: cleanDomain,
    targetRole,
  };
}

function sanitizeNamePart(part: string): string {
  return part.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Deterministic Email Permutator generating corporate patterns (first@, first.last@, flast@, etc.)
 * while enforcing the hard rule against shared/role inboxes.
 */
export function permuteEmails(
  firstName: string,
  lastName: string,
  domain: string,
): Array<{ email: string; pattern: string }> {
  const first = sanitizeNamePart(firstName);
  const last = sanitizeNamePart(lastName);
  const cleanDomain = domain
    .trim()
    .replace(/^@/, '')
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .split('/')[0]!
    .toLowerCase();

  if (!first || !cleanDomain || !cleanDomain.includes('.')) return [];

  const candidates: Array<{ email: string; pattern: string }> = [
    { email: `${first}@${cleanDomain}`, pattern: 'first@' },
  ];

  if (last) {
    candidates.push(
      { email: `${first}.${last}@${cleanDomain}`, pattern: 'first.last@' },
      { email: `${first[0]}${last}@${cleanDomain}`, pattern: 'flast@' },
      { email: `${first}_${last}@${cleanDomain}`, pattern: 'first_last@' },
      { email: `${first[0]}.${last}@${cleanDomain}`, pattern: 'f.last@' },
    );
  }

  return candidates.filter((c) => !isSharedRoleInbox(c.email));
}

export async function verifyDomainMx(
  domain: string,
  mxLookup: (d: string) => Promise<Array<{ exchange: string; priority: number }>> = (d) => dns.resolveMx(d),
): Promise<boolean> {
  const cleanDomain = domain.trim().toLowerCase();
  if (!cleanDomain || !cleanDomain.includes('.')) return false;
  try {
    const records = await mxLookup(cleanDomain);
    return Array.isArray(records) && records.length > 0 && Boolean(records[0]?.exchange);
  } catch {
    return false;
  }
}

export async function resolveAndVerifyContactEmail(input: {
  firstName: string;
  lastName: string;
  companyDomain: string;
  mxLookup?: (domain: string) => Promise<Array<{ exchange: string; priority: number }>>;
  mailboxProbe?: (email: string) => Promise<boolean>;
}): Promise<{
  mxValid: boolean;
  bestEmail: string | null;
  verified: boolean;
  candidates: EmailPermutationCandidate[];
}> {
  const rawCandidates = permuteEmails(input.firstName, input.lastName, input.companyDomain);
  if (rawCandidates.length === 0) {
    return { mxValid: false, bestEmail: null, verified: false, candidates: [] };
  }

  const mxValid = await verifyDomainMx(input.companyDomain, input.mxLookup);
  const candidates: EmailPermutationCandidate[] = [];

  for (const c of rawCandidates) {
    if (isSharedRoleInbox(c.email)) continue;
    let mailboxVerified = false;
    if (mxValid && input.mailboxProbe) {
      try {
        mailboxVerified = await input.mailboxProbe(c.email);
      } catch {
        mailboxVerified = false;
      }
    }
    candidates.push({
      email: c.email,
      pattern: c.pattern,
      mxValid,
      mailboxVerified,
    });
  }

  const verifiedMatch = candidates.find((c) => c.mailboxVerified) ?? null;
  const bestEmail = verifiedMatch?.email ?? (mxValid ? (candidates[0]?.email ?? null) : null);

  return {
    mxValid,
    bestEmail,
    verified: Boolean(verifiedMatch),
    candidates,
  };
}
