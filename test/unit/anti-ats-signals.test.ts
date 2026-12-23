import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computeOutreachStats,
  createOutreachCampaign,
  dispatchCampaigns,
  getOutreachCampaign,
  processImapRepliesAndBounces,
  recordMicrositeOpen,
} from '../../src/outreach/campaigns.js';
import {
  isSharedRoleInbox,
  permuteEmails,
  resolveAndVerifyContactEmail,
  resolveDecisionMakerTier,
} from '../../src/signals/contact-resolver.js';
import { listHiringSignals, runSignalsIngestor, sweepExpiredItems } from '../../src/signals/ingestor.js';
import { openDb } from '../../src/store/db.js';

describe('Phase 7: Anti-ATS Signal Radar, Contact Resolver, Campaigns & Microsites', () => {
  it('ingests Seed-Series B funding, HN, and YC signals with 48h TTL and sweeps expired items', async () => {
    const db = openDb(':memory:');
    const t0 = new Date('2026-12-01T08:00:00.000Z');

    const rssFeed = `
      <rss><channel>
        <item>
          <title>NovaPay raises $12M Series A for AI fintech infrastructure</title>
          <description>Building real-time payments and iOS mobile SDKs for fintech teams.</description>
          <link>https://novapay.dev/blog/series-a</link>
        </item>
        <item>
          <title>OldBakery raises Series C for retail stores</title>
          <description>Expanding brick and mortar bakeries.</description>
          <link>https://oldbakery.com/news</link>
        </item>
      </channel></rss>
    `;

    const res = await runSignalsIngestor(db, {
      now: t0,
      fundingFeedContents: [rssFeed],
      hnComments: [{ id: 123, text: 'AcmeAI | Applied AI Engineer | Remote | https://acmeai.io' }],
      ycListings: [
        {
          companyName: 'DevForge',
          companyDomain: 'devforge.dev',
          batch: 'W25',
          companySize: 18,
          roleTitle: 'Systems Architect',
          description: 'Developer tools CLI and distributed Rust build cache.',
          url: 'https://devforge.dev/jobs',
        },
      ],
    });

    // OldBakery (Series C, non-tech) should be filtered out
    expect(res.ingestedCount).toBe(3);
    const active = listHiringSignals(db);
    expect(active.length).toBe(3);

    const fundingSig = active.find((s) => s.signalSource === 'funding')!;
    expect(fundingSig.companyName).toBe('NovaPay');
    expect(fundingSig.inferredRoles).toContain('Senior iOS Engineer');
    expect(fundingSig.inferredRoles).toContain('Applied AI Engineer');
    expect(new Date(fundingSig.expiresAt).getTime() - new Date(fundingSig.discoveredAt).getTime()).toBe(
      48 * 60 * 60 * 1000,
    );

    // Insert an expired job and sweep 49 hours later
    db.prepare(
      `INSERT INTO jobs (id, canonical_key, duplicate_key, employer, title, remote_policy, employment_type, description_json, description_text, status, first_seen_at, last_seen_at, expires_at)
       VALUES ('job-exp', 'manual:1', 'dup1', 'GhostCo', 'Ghost Role', 'remote', 'full_time', '[]', 'desc', 'OPEN', ?, ?, ?)`,
    ).run(t0.toISOString(), t0.toISOString(), new Date(t0.getTime() + 48 * 60 * 60 * 1000).toISOString());

    const tAfter = new Date(t0.getTime() + 49 * 60 * 60 * 1000);
    const swept = sweepExpiredItems(db, tAfter);
    expect(swept.sweptSignals).toBe(3);
    expect(swept.sweptJobs).toBe(1);
    expect(listHiringSignals(db).length).toBe(0);
  });

  it('resolves decision-maker tiers, permutes emails, and rejects shared/role inboxes', async () => {
    expect(resolveDecisionMakerTier(25, 'novapay.dev', 'Senior iOS').targetTitles).toContain('Founder');
    expect(resolveDecisionMakerTier(200, 'midco.io', 'Backend').targetTitles).toContain('Engineering Manager');
    expect(resolveDecisionMakerTier(1200, 'bigco.com', 'Staff').targetTitles).toContain('Team Hiring Manager');

    expect(isSharedRoleInbox('careers@example.com')).toBe(true);
    expect(isSharedRoleInbox('jobs@example.com')).toBe(true);
    expect(isSharedRoleInbox('info@example.com')).toBe(true);
    expect(isSharedRoleInbox('hello@example.com')).toBe(true);
    expect(isSharedRoleInbox('hr@example.com')).toBe(true);
    expect(isSharedRoleInbox('alex@example.com')).toBe(false);

    // Rejects shared inbox even if first name were "info"
    expect(permuteEmails('Info', 'Team', 'example.com').some((c) => c.email === 'info@example.com')).toBe(false);

    const resolved = await resolveAndVerifyContactEmail({
      firstName: 'Alex',
      lastName: 'Rivera',
      companyDomain: 'example.com',
      mxLookup: async () => [{ exchange: 'aspmx.l.google.com', priority: 1 }],
      mailboxProbe: async (email) => email === 'alex.rivera@example.com',
    });

    expect(resolved.mxValid).toBe(true);
    expect(resolved.verified).toBe(true);
    expect(resolved.bestEmail).toBe('alex.rivera@example.com');
  });

  it('builds voice-matched outreach with microsite, enforces sending modes, cancels follow-ups on reply/bounce, and computes stats', () => {
    const db = openDb(':memory:');
    const tmpSitesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-sites-'));
    const weekday = new Date('2026-12-01T09:00:00.000Z'); // Tuesday

    // Create 1 high-conviction funding campaign (score 90) and 1 lower-score ATS campaign (score 75)
    const c1 = createOutreachCampaign(db, {
      signalSource: 'funding',
      templateType: 'founder_direct',
      companyName: 'NovaPay',
      companyDomain: 'novapay.dev',
      targetRole: 'Applied AI Engineer',
      signalSummary: 'Raised $12M Series A for AI payments',
      score: 90,
      contactName: 'Alex Rivera',
      contactEmail: 'alex.rivera@example.com',
      emailVerified: true,
      sendingMode: 'hybrid',
      profile: {
        fullName: 'Jane Doe',
        githubUrl: 'https://github.com/janedoe',
        experience: [
          {
            role: 'Senior Engineer',
            company: 'Acme',
            bullets: ['Cut payment latency by 42% at 15,000 RPS'],
            verified: true,
          },
        ],
      },
      voiceProfile: {
        samples: ['Direct, concise notes.'],
        neverUseWords: ['synergy', 'passionate'],
      },
      micrositeDir: tmpSitesDir,
      now: weekday,
    });

    const c2 = createOutreachCampaign(db, {
      signalSource: 'ats',
      templateType: 'hiring_manager',
      companyName: 'SlowCorp',
      companyDomain: 'slowcorp.com',
      targetRole: 'Backend Engineer',
      score: 75,
      contactName: 'Sam Lee',
      contactEmail: 'sam@example.com',
      emailVerified: true,
      sendingMode: 'hybrid',
      micrositeDir: tmpSitesDir,
      now: weekday,
    });

    // High-conviction campaign generated microsite HTML
    expect(c1.micrositePath).toBe(path.join(tmpSitesDir, 'novapay', 'index.html'));
    expect(fs.existsSync(c1.micrositePath!)).toBe(true);
    const html = fs.readFileSync(c1.micrositePath!, 'utf8');
    expect(html).toContain("What You're Building");
    expect(html).toContain('Cut payment latency by 42%');

    // Day 3, 5, 7 follow-ups scheduled
    expect(c1.followups.map((f) => f.day)).toEqual([3, 5, 7]);
    expect(c1.followups.every((f) => f.status === 'SCHEDULED')).toBe(true);

    // Hybrid mode: auto-sends c1 (verified + score 90 >= 88), queues c2 (score 75 < 88)
    const dispatch = dispatchCampaigns(db, { sendingMode: 'hybrid', now: weekday });
    expect(dispatch.sentIds).toEqual([c1.id]);
    expect(dispatch.queuedIds).toEqual([c2.id]);

    // Record microsite open webhook
    expect(recordMicrositeOpen(db, c1.id, weekday)).toBe(true);

    // IMAP reply cancels scheduled follow-ups
    const imapRes = processImapRepliesAndBounces(
      db,
      [{ from: 'Alex Rivera <alex.rivera@example.com>', subject: 'Re: Applied AI Engineer at NovaPay' }],
      weekday,
    );
    expect(imapRes.repliesDetected).toBe(1);
    const updatedC1 = getOutreachCampaign(db, c1.id)!;
    expect(updatedC1.status).toBe('REPLIED');
    expect(updatedC1.followups.every((f) => f.status === 'CANCELLED')).toBe(true);

    // Closed-loop outreach evals
    const stats = computeOutreachStats(db);
    expect(stats.totals.sent).toBe(1);
    expect(stats.totals.opened).toBe(1);
    expect(stats.totals.replied).toBe(1);
    expect(stats.totals.openRate).toBe(100);
    expect(stats.totals.replyRate).toBe(100);
    expect(stats.bySignalSource.some((r) => r.key === 'funding')).toBe(true);
    expect(stats.byTemplateType.some((r) => r.key === 'founder_direct')).toBe(true);

    fs.rmSync(tmpSitesDir, { recursive: true, force: true });
  });
});
