import { describe, expect, it } from 'vitest';
import {
  checkCompanyCooldown,
  DEFAULT_DAILY_ATS_CAP,
  DEFAULT_DAILY_OUTREACH_CAP,
  getDailyTouchCounts,
  normalizeCompanyKey,
  recordCompanyTouch,
} from '../../src/career/cooldowns.js';
import { redactPii, rehydratePii } from '../../src/core/pii-redactor.js';
import { lintOutreachDraft } from '../../src/outreach/linter.js';
import { buildColdOutreachDraft, type ColdOutreachArchetype } from '../../src/outreach/templates.js';
import { openDb } from '../../src/store/db.js';

describe('PII Redactor', () => {
  it('redacts email, phone, and address before LLM calls and rehydrates locally', () => {
    const pii = {
      email: 'alex.dev@example.com',
      phone: '+1 (555) 234-5678',
      address: '42 Market Street, San Francisco',
    };
    const raw = 'Contact alex.dev@example.com or +1 (555) 234-5678. Mailing address: 42 Market Street, San Francisco.';

    const redacted = redactPii(raw, pii);
    expect(redacted).not.toContain('alex.dev@example.com');
    expect(redacted).not.toContain('234-5678');
    expect(redacted).not.toContain('42 Market Street');
    expect(redacted).toContain('{{EMAIL}}');
    expect(redacted).toContain('{{PHONE}}');
    expect(redacted).toContain('{{ADDRESS}}');

    const restored = rehydratePii(redacted, pii);
    expect(restored).toBe(raw);
  });
});

describe('Outreach Anti-Slop Linter', () => {
  it('rejects AI clichés, excessive em-dashes, and >110 word cold emails', () => {
    const longBody = Array.from({ length: 115 }, (_, i) => `word${i}`).join(' ');
    const res = lintOutreachDraft(
      'This subject line has way too many words here',
      `I am thrilled to delve into synergy — and leverage — ${longBody}`,
    );

    expect(res.passed).toBe(false);
    expect(res.cliches).toEqual(expect.arrayContaining(['delve', 'thrilled', 'synergy', 'leverage']));
    expect(res.emDashCount).toBe(2);
    expect(res.bodyWordCount).toBeGreaterThan(110);
    expect(res.subjectWordCount).toBeGreaterThan(6);
    expect(res.errors.length).toBeGreaterThanOrEqual(4);
  });

  it('flags missing proof-of-work as a warning while passing clean concise drafts', () => {
    const res = lintOutreachDraft(
      'Backend role at Acme',
      'Hi Sam,\n\nI applied for the Backend Engineer role. Open to a 10-minute chat this week?\n\nAlex',
    );
    expect(res.passed).toBe(true);
    expect(res.hasProofOfWork).toBe(false);
    expect(res.warnings.length).toBe(1);
  });

  it('passes all 6 cold outreach archetypes out of the box', () => {
    const archetypes: ColdOutreachArchetype[] = [
      'founder_direct',
      'hiring_manager',
      'recruiter_fast_track',
      'technical_peer',
      'value_teardown',
      'short_followup',
    ];

    for (const archetype of archetypes) {
      const draft = buildColdOutreachDraft({
        archetype,
        employer: 'Acme',
        title: 'Systems Engineer',
        candidateName: 'Alex',
        contactName: 'Jordan Lee',
        proofMetric: 'cut p99 API latency by 42% across 15M daily requests',
        proofUrl: 'https://github.com/alex/fast-queue',
      });
      const lint = lintOutreachDraft(draft.subject, draft.body);
      expect(lint.passed, `Archetype ${archetype} failed: ${lint.errors.join('; ')}`).toBe(true);
      expect(lint.hasProofOfWork).toBe(true);
      expect(lint.bodyWordCount).toBeLessThanOrEqual(110);
      expect(lint.subjectWordCount).toBeLessThanOrEqual(6);
    }
  });
});

describe('Company Cooldowns & Daily Caps', () => {
  it('enforces 30-day per-company cooldowns and tracks daily caps', () => {
    const db = openDb(':memory:');
    try {
      expect(normalizeCompanyKey('https://www.Acme.com/careers')).toBe('acme.com');

      const day1 = '2026-11-01T10:00:00.000Z';
      const day10 = '2026-11-11T10:00:00.000Z';
      const day35 = '2026-12-06T10:00:00.000Z';

      expect(checkCompanyCooldown(db, 'acme.com', 'application', day1).allowed).toBe(true);
      recordCompanyTouch(db, 'acme.com', 'application', day1);

      const blocked = checkCompanyCooldown(db, 'acme.com', 'application', day10);
      expect(blocked.allowed).toBe(false);
      expect(blocked.daysRemaining).toBe(20);

      // Outreach channel is tracked separately from application channel
      expect(checkCompanyCooldown(db, 'acme.com', 'outreach', day10).allowed).toBe(true);

      // After 30 days, application cooldown expires
      expect(checkCompanyCooldown(db, 'acme.com', 'application', day35).allowed).toBe(true);

      const caps = getDailyTouchCounts(db, day1);
      expect(caps.applicationsToday).toBe(0);
      expect(caps.outreachToday).toBe(0);
      expect(caps.atsCapRemaining).toBe(DEFAULT_DAILY_ATS_CAP);
      expect(caps.outreachCapRemaining).toBe(DEFAULT_DAILY_OUTREACH_CAP);
    } finally {
      db.close();
    }
  });
});
