import { describe, expect, it } from 'vitest';
import { computeCompDelta, parseSalaryUsdRange } from '../../src/career/compensation.js';
import { syncBoard } from '../../src/career/jobs.js';
import {
  bandForScore,
  evaluateDeterministicCriteria,
  type RecruiterProfileContext,
  saveApplicationRecruiterScore,
  scoreAndGateResume,
  scoreResume,
} from '../../src/career/recruiter-scorer.js';
import { openDb } from '../../src/store/db.js';

const STRONG_RESUME = `
Jane Doe
Senior Backend Engineer
jane.doe@example.com | +1 415 555 0199 | https://linkedin.com/in/janedoe | https://github.com/janedoe

SUMMARY
Senior Backend Engineer specializing in distributed TypeScript, PostgreSQL, and Kubernetes systems.

EXPERIENCE
Senior Backend Engineer — Acme Corp (Jan 2022 - Present)
• Redesigned payment processing pipeline on Kubernetes and PostgreSQL, reducing p99 latency by 42% across 15,000 RPS.
• Built idempotent webhook ingestion in TypeScript and Redis, cutting duplicate charges by 99.4% and saving $180,000/yr.
• Led migration of 12 microservices to AWS EKS with zero downtime across 2.5M daily active users.

Backend Engineer — Acme Corp (Jan 2020 - Dec 2021)
• Implemented GDPR audit logging pipeline in Kafka, achieving 100% compliance across 40TB of event data.

EDUCATION
B.S. in Computer Science — State University (2019)
`.trim();

const STRONG_PROFILE: RecruiterProfileContext = {
  fullName: 'Jane Doe',
  email: 'jane.doe@example.com',
  phone: '+1 415 555 0199',
  linkedinUrl: 'https://linkedin.com/in/janedoe',
  githubUrl: 'https://github.com/janedoe',
  graduationYear: 2019,
  currentCompUsd: 150000,
  experience: [
    {
      role: 'Senior Backend Engineer',
      company: 'Acme Corp',
      startDate: 'Jan 2022',
      endDate: 'Present',
      isCurrent: true,
      bullets: [
        'Redesigned payment processing pipeline on Kubernetes and PostgreSQL, reducing p99 latency by 42% across 15,000 RPS.',
        'Built idempotent webhook ingestion in TypeScript and Redis, cutting duplicate charges by 99.4% and saving $180,000/yr.',
      ],
      verified: true,
    },
    {
      role: 'Backend Engineer',
      company: 'Acme Corp',
      startDate: 'Jan 2020',
      endDate: 'Dec 2021',
      isCurrent: false,
      bullets: [
        'Implemented GDPR audit logging pipeline in Kafka, achieving 100% compliance across 40TB of event data.',
      ],
      verified: true,
    },
  ],
};

const TARGET_JD =
  'Senior Backend Engineer. Build scalable TypeScript, PostgreSQL, Redis, Kafka, and Kubernetes services on AWS.';

describe('Recruiter-Grade Resume Scorer', () => {
  it('scores a strong, quantified, single-column resume >= 80 (Very Good / Excellent)', async () => {
    const report = await scoreResume({
      resumeText: STRONG_RESUME,
      jdText: TARGET_JD,
      jdTitle: 'Senior Backend Engineer',
      profile: STRONG_PROFILE,
      pageCount: 1,
      targetPages: 1,
    });

    expect(report.score).toBeGreaterThanOrEqual(80);
    expect(['Very Good', 'Excellent']).toContain(report.band);
    expect(report.needsAttention).toBe(false);
    expect(report.criteria.careerStory.capApplied).toBeNull();
    expect(report.impactMetricDensity.cap).toBe(100);
  });

  it('applies ATS Parseability penalties for missing email, phone, headers, multi-column, and undated roles', () => {
    const det = evaluateDeterministicCriteria({
      resumeText: 'John Smith\nSoftware Developer\n• Built things',
      jdText: TARGET_JD,
      multiColumnDetected: true,
      profile: {},
    });

    // Missing email (-20), phone (-20), Experience (-20), Education (-20), multi-col (-20), undated (-20) => clamped 0
    expect(det.atsParseability.score).toBe(0);
    expect(det.atsParseability.deductions.length).toBe(6);
  });

  it('enforces Format hard caps for page overflow (>1 in 1-page mode) and cut-off lines', () => {
    const overflow = evaluateDeterministicCriteria({
      resumeText: STRONG_RESUME,
      jdText: TARGET_JD,
      profile: STRONG_PROFILE,
      pageCount: 2,
      targetPages: 1,
    });
    expect(overflow.format.capApplied).toBe(70);
    expect(overflow.format.score).toBeLessThanOrEqual(70);

    const cutoff = evaluateDeterministicCriteria({
      resumeText: `${STRONG_RESUME}\n• Cut off mid word hyph-`,
      jdText: TARGET_JD,
      profile: STRONG_PROFILE,
      pageCount: 1,
      targetPages: 1,
    });
    expect(cutoff.format.capApplied).toBe(80);
    expect(cutoff.format.score).toBeLessThanOrEqual(80);
  });

  it('enforces Trust Signals hard caps for missing LinkedIn (70) and missing LinkedIn + grad year (45)', () => {
    const noLinkedin = evaluateDeterministicCriteria({
      resumeText: STRONG_RESUME.replace('https://linkedin.com/in/janedoe', ''),
      jdText: TARGET_JD,
      profile: { ...STRONG_PROFILE, linkedinUrl: null },
    });
    expect(noLinkedin.trustSignals.capApplied).toBe(70);
    expect(noLinkedin.trustSignals.score).toBeLessThanOrEqual(70);

    const noLinkedinNoGrad = evaluateDeterministicCriteria({
      resumeText: STRONG_RESUME.replace('https://linkedin.com/in/janedoe', '').replace('(2019)', ''),
      jdText: TARGET_JD,
      profile: { ...STRONG_PROFILE, linkedinUrl: null, graduationYear: null, education: [] },
    });
    expect(noLinkedinNoGrad.trustSignals.capApplied).toBe(45);
    expect(noLinkedinNoGrad.trustSignals.score).toBeLessThanOrEqual(45);
  });

  it('groups consecutive promotions at the same company and caps Career Story on >6m gaps or 3+ short stints', () => {
    // 2 promotions at same company = 1 stint => no job-hopping penalty
    const promoOnly = evaluateDeterministicCriteria({
      resumeText: STRONG_RESUME,
      jdText: TARGET_JD,
      profile: STRONG_PROFILE,
    });
    expect(promoOnly.careerStory.score).toBe(100);
    expect(promoOnly.careerStory.capApplied).toBeNull();

    // Unexplained 10-month gap => cap 70
    const withGap = evaluateDeterministicCriteria({
      resumeText: STRONG_RESUME,
      jdText: TARGET_JD,
      profile: {
        ...STRONG_PROFILE,
        experience: [
          { role: 'Senior', company: 'Beta Inc', startDate: 'Jan 2024', endDate: 'Present', isCurrent: true },
          { role: 'Engineer', company: 'Alpha Inc', startDate: 'Jan 2021', endDate: 'Feb 2023' },
        ],
      },
    });
    expect(withGap.careerStory.capApplied).toBe(70);
    expect(withGap.careerStory.score).toBeLessThanOrEqual(70);

    // 3+ distinct employers with tenure < 12 months => cap 70
    const jobHopper = evaluateDeterministicCriteria({
      resumeText: STRONG_RESUME,
      jdText: TARGET_JD,
      profile: {
        ...STRONG_PROFILE,
        experience: [
          { role: 'Dev', company: 'Co3', startDate: 'Jan 2024', endDate: 'Aug 2024' },
          { role: 'Dev', company: 'Co2', startDate: 'May 2023', endDate: 'Dec 2023' },
          { role: 'Dev', company: 'Co1', startDate: 'Sep 2022', endDate: 'Apr 2023' },
        ],
      },
    });
    expect(jobHopper.careerStory.capApplied).toBe(70);
    expect(jobHopper.careerStory.score).toBeLessThanOrEqual(70);
  });

  it('redacts PII before semantic review and enforces Impact (<25% => 65) and Title (slash => 60) caps', async () => {
    let seenRedacted = '';
    const unquantifiedResume = `
Jane Doe
PM / Architect / Dev
jane.doe@example.com | +1 415 555 0199 | https://linkedin.com/in/janedoe

EXPERIENCE
Engineer — Acme Corp (Jan 2022 - Present)
• Worked on backend services and helped the team.
• Assisted with database migrations and code reviews.
• Participated in sprint planning and documentation.
• Supported production deployments and on-call rotation.
• Collaborated with product managers on feature specs.

EDUCATION
B.S. Computer Science (2019)
`.trim();

    const report = await scoreResume({
      resumeText: unquantifiedResume,
      jdText: TARGET_JD,
      jdTitle: 'Senior Backend Engineer',
      profile: STRONG_PROFILE,
      semanticReviewer: (redacted) => {
        seenRedacted = redacted;
        return {
          impactScore: 95, // Should be capped at 65 because 0% < 25%
          titleScore: 92, // Should be capped at 60 because of "PM / Architect / Dev"
          relevanceScore: 80,
          flaggedLines: [
            {
              original_quote: 'PM / Architect / Dev',
              criterion: 'title',
              why_it_hurts: 'Lists multiple slash-separated functions.',
              truth_locked_fix: 'Senior Backend Engineer',
            },
            {
              original_quote: 'Worked on backend services and helped the team.',
              criterion: 'impact',
              why_it_hurts: 'No metric or outcome.',
              truth_locked_fix: 'Worked on backend services, achieving [ADD METRIC].',
            },
          ],
        };
      },
    });

    expect(seenRedacted).not.toContain('jane.doe@example.com');
    expect(seenRedacted).not.toContain('415 555 0199');
    expect(seenRedacted).toContain('{{EMAIL}}');
    expect(seenRedacted).toContain('{{PHONE}}');
    expect(report.impactMetricDensity.cap).toBe(65);
    expect(report.criteria.impactQuality.score).toBe(65);
    expect(report.criteria.titleAndLevel.score).toBe(60);
    expect(report.flaggedLines.some((f) => f.truth_locked_fix.includes('[ADD METRIC]'))).toBe(true);
  });

  it('runs 1 automated tightening pass when score < 80 and flags NEEDS_ATTENTION if still < 80', async () => {
    const weakResume = `
Jane Doe
PM / Architect / Dev
jane.doe@example.com | +1 415 555 0199

EXPERIENCE
Engineer — Acme Corp (Jan 2022 - Present)
• Worked on backend services.
`.trim();

    const { report, tightenedText } = await scoreAndGateResume({
      resumeText: weakResume,
      jdText: TARGET_JD,
      jdTitle: 'Senior Backend Engineer',
      profile: {
        email: 'jane.doe@example.com',
        phone: '+1 415 555 0199',
      },
    });

    expect(report.tighteningApplied).toBe(true);
    expect(tightenedText).not.toBeNull();
    expect(tightenedText).toContain('Senior Backend Engineer');
    expect(report.score).toBeLessThan(80);
    expect(report.needsAttention).toBe(true);
  });

  it('persists recruiter score, breakdown, and flagged lines in applications table and parses job USD salary', async () => {
    const db = openDb(':memory:');

    syncBoard(db, 'greenhouse', 'acme', [
      {
        source: 'greenhouse',
        board: 'acme',
        sourceJobId: 'job-1',
        employer: 'Acme Corp',
        title: 'Senior Backend Engineer',
        locationText: 'Remote (US)',
        remotePolicy: 'remote',
        employmentType: 'full_time',
        department: 'Engineering',
        salary: null,
        description: [{ type: 'paragraph', text: 'Compensation: $160,000 - $200,000 per year plus equity.' }],
        applyUrl: 'https://boards.greenhouse.io/acme/jobs/1',
        postingUrl: 'https://boards.greenhouse.io/acme/jobs/1',
        publishedAt: new Date().toISOString(),
        unresolved: [],
      },
    ]);

    const jobRow = db.prepare('SELECT id, salary_min_usd, salary_max_usd FROM jobs LIMIT 1').get() as {
      id: string;
      salary_min_usd: number | null;
      salary_max_usd: number | null;
    };
    expect(jobRow.salary_min_usd).toBe(160000);
    expect(jobRow.salary_max_usd).toBe(200000);

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO applications (id, job_id, state, mode, current_version, created_at, updated_at)
       VALUES ('app-1', ?, 'DRAFTED', 'manual', 1, ?, ?)`,
    ).run(jobRow.id, now, now);

    const report = await scoreResume({
      resumeText: STRONG_RESUME,
      jdText: TARGET_JD,
      jdTitle: 'Senior Backend Engineer',
      profile: STRONG_PROFILE,
    });
    saveApplicationRecruiterScore(db, 'app-1', report);

    const stored = db
      .prepare(
        `SELECT recruiter_score, recruiter_band, criteria_breakdown_json, flagged_lines_json, recruiter_needs_attention
         FROM applications WHERE id = 'app-1'`,
      )
      .get() as {
      recruiter_score: number;
      recruiter_band: string;
      criteria_breakdown_json: string;
      flagged_lines_json: string;
      recruiter_needs_attention: number;
    };

    expect(stored.recruiter_score).toBe(report.score);
    expect(stored.recruiter_band).toBe(bandForScore(report.score));
    expect(JSON.parse(stored.criteria_breakdown_json)).toHaveProperty('atsParseability');
    expect(Array.isArray(JSON.parse(stored.flagged_lines_json))).toBe(true);
    expect(stored.recruiter_needs_attention).toBe(report.needsAttention ? 1 : 0);

    const delta = computeCompDelta(jobRow.salary_min_usd, jobRow.salary_max_usd, 150000);
    expect(delta).not.toBeNull();
    expect(delta!.midpointAnnualDelta).toBe(30000); // midpoint 180k - 150k = +30k/yr
    expect(delta!.midpointMonthlyDelta).toBe(2500); // +2.5k/mo
  });

  it('parses varied USD salary formats including k-suffix and hourly rates', () => {
    expect(parseSalaryUsdRange(null, 'Base pay: $140k - $180k/yr')).toEqual({
      minUsd: 140000,
      maxUsd: 180000,
    });
    expect(parseSalaryUsdRange(null, 'Rate: $75/hr - $95/hr')).toEqual({
      minUsd: 156000,
      maxUsd: 197600,
    });
  });
});
