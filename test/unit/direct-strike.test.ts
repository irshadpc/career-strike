import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApplicationService } from '../../src/applications/service.js';
import { syncBoard } from '../../src/career/jobs.js';
import {
  approveAndQueueDirectItem,
  dispatchDirectOutbox,
  getDirectPulseAndStats,
  handoffJobToDirectStrike,
  listDirectByTriage,
  listDirectFeed,
  triageDirectItem,
  updateDirectProfile,
} from '../../src/direct/service.js';
import { insertHiringSignals } from '../../src/signals/ingestor.js';
import { openDb } from '../../src/store/db.js';
import { DocumentVault } from '../../src/vault/documents.js';
import { FileSecretStore } from '../../src/vault/secrets.js';

describe('Direct Strike Mode', () => {
  it('enforces 48h TTL auto-expiry on the 48-Hour Feed', () => {
    const db = openDb(':memory:');
    const t0 = new Date('2026-12-01T08:00:00.000Z');

    insertHiringSignals(
      db,
      [
        {
          signalSource: 'funding',
          companyName: 'FreshAI',
          companyDomain: 'freshai.dev',
          title: 'FreshAI (Seed) — Applied AI Engineer',
          summary: 'Raised $4M Seed for AI agents.',
          inferredRoles: ['Applied AI Engineer'],
          score: 90,
        },
      ],
      t0,
    );

    const activeFeed = listDirectFeed(db, new Date(t0.getTime() + 10 * 60 * 60 * 1000));
    expect(activeFeed.length).toBe(1);
    expect(activeFeed[0]!.companyName).toBe('FreshAI');

    // 49 hours later: item expires automatically
    const afterExpiry = listDirectFeed(db, new Date(t0.getTime() + 49 * 60 * 60 * 1000));
    expect(afterExpiry.length).toBe(0);
    expect(listDirectByTriage(db, 'EXPIRED').length).toBe(1);
  });

  it('supports Classic <-> Direct cross-mode handoff with zero duplication', async () => {
    const db = openDb(':memory:');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-direct-'));
    const apps = new ApplicationService(
      db,
      new FileSecretStore(path.join(tmpDir, 'secrets')),
      new DocumentVault(db, path.join(tmpDir, 'vault')),
      async () => [],
    );

    const t0 = new Date('2026-12-01T08:00:00.000Z');
    syncBoard(
      db,
      'greenhouse',
      'acme',
      [
        {
          source: 'greenhouse',
          board: 'acme',
          sourceJobId: 'j-1',
          employer: 'Acme Corp',
          title: 'Staff Systems Engineer',
          locationText: 'Remote',
          remotePolicy: 'remote',
          employmentType: 'full_time',
          department: 'Core',
          salary: null,
          description: [{ type: 'paragraph', text: 'Build distributed TypeScript services.' }],
          applyUrl: 'https://boards.greenhouse.io/acme/jobs/1',
          postingUrl: 'https://boards.greenhouse.io/acme/jobs/1',
          publishedAt: t0.toISOString(),
          unresolved: [],
        },
      ],
      t0,
    );

    const jobId = (db.prepare('SELECT id FROM jobs LIMIT 1').get() as { id: string }).id;

    // 1. Classic -> Direct handoff ("Direct Strike this Role")
    const striked = handoffJobToDirectStrike(db, jobId, {
      matchScore: 88,
      micrositeDir: path.join(tmpDir, 'sites'),
      now: t0,
    })!;
    expect(striked.triageStatus).toBe('STRIKED');
    expect(striked.jobId).toBe(jobId);
    expect(striked.draftSubject).toContain('Staff Systems Engineer');

    // 2. Direct -> Classic ATS handoff ("Move to Classic ATS") creates application without duplicating job
    const moved = await triageDirectItem(db, striked.id, 'SEND_TO_ATS', { applications: apps, now: t0 });
    expect(moved!.triageStatus).toBe('SENT_TO_ATS');
    expect(apps.byJob(jobId)).not.toBeNull();

    // Calling SEND_TO_ATS again does not duplicate the application
    await triageDirectItem(db, striked.id, 'SEND_TO_ATS', { applications: apps, now: t0 });
    expect(apps.list().length).toBe(1);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces <= 110 word slop-linter limit, banned words, and daily send cap', () => {
    const db = openDb(':memory:');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-cap-'));
    const t0 = new Date('2026-12-01T08:00:00.000Z');

    updateDirectProfile(db, {
      bannedWords: ['synergy', 'passionate'],
      dailyCap: 2,
    });

    insertHiringSignals(
      db,
      [
        { signalSource: 'funding', companyName: 'Co1', title: 'Co1 — Eng', summary: 'Seed AI', score: 92 },
        { signalSource: 'funding', companyName: 'Co2', title: 'Co2 — Eng', summary: 'Seed AI', score: 91 },
        { signalSource: 'funding', companyName: 'Co3', title: 'Co3 — Eng', summary: 'Seed AI', score: 90 },
      ],
      t0,
    );

    const feed = listDirectFeed(db, t0);
    expect(feed.length).toBe(3);

    // Strike all 3
    for (const item of feed) {
      triageDirectItem(db, item.id, 'STRIKE', { micrositeDir: path.join(tmpDir, 'sites'), now: t0 });
    }

    const striked = listDirectByTriage(db, 'STRIKED');
    expect(striked.length).toBe(3);

    // Reject > 110 words
    const longBody = Array.from({ length: 120 }, () => 'word').join(' ');
    const tooLong = approveAndQueueDirectItem(db, striked[0]!.id, {
      draftSubject: 'Hello',
      draftBody: longBody,
    });
    expect(tooLong.ok).toBe(false);

    // Reject banned word
    const banned = approveAndQueueDirectItem(db, striked[0]!.id, {
      draftSubject: 'Hello',
      draftBody: 'I am passionate about building systems.',
    });
    expect(banned.ok).toBe(false);

    // Approve all 3 with valid concise copy
    for (const item of striked) {
      const ok = approveAndQueueDirectItem(db, item.id, {
        draftSubject: `${item.companyName} role`,
        draftBody: 'Hi team, cut API latency by 40% in production. Worth a quick chat?',
      });
      expect(ok.ok).toBe(true);
    }

    // Dispatch respects dailyCap = 2
    const dispatched = dispatchDirectOutbox(db, t0);
    expect(dispatched.sentIds.length).toBe(2);
    expect(dispatched.remainingCap).toBe(0);

    const { stats } = getDirectPulseAndStats(db, t0);
    expect(stats.sentToday).toBe(2);
    expect(stats.dailyCap).toBe(2);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
