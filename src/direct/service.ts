import { randomBytes } from 'node:crypto';
import type { ApplicationService } from '../applications/service.js';
import { addManualJob } from '../career/jobs.js';
import { loadProfileContext } from '../career/recruiter-scorer.js';
import { buildVoiceMatchedOutreach, loadVoiceProfile } from '../outreach/campaigns.js';
import { lintOutreachDraft } from '../outreach/linter.js';
import { generateMicrosite, shouldGenerateMicrosite } from '../outreach/microsite-gen.js';
import { permuteEmails, resolveDecisionMakerTier } from '../signals/contact-resolver.js';
import { computeExpiresAt, listHiringSignals } from '../signals/ingestor.js';
import type { Db } from '../store/db.js';

export type DirectSendMode = 'approve_each' | 'hybrid' | 'autopilot';
export type DirectTriageStatus = 'PENDING' | 'STRIKED' | 'SENT_TO_ATS' | 'PASSED' | 'EXPIRED';
export type DirectOutboxStatus = 'DRAFT' | 'QUEUED' | 'PAUSED' | 'SENT' | 'REPLIED' | 'BOUNCED' | 'CANCELLED';

export interface DirectProfileRecord {
  voiceSamples: string[];
  bannedWords: string[];
  sendMode: DirectSendMode;
  dailyCap: number;
  updatedAt: string;
}

export interface DirectQueueItem {
  id: string;
  jobId: string | null;
  signalId: string | null;
  companyName: string;
  companyDomain: string | null;
  targetRole: string;
  signalSource: string;
  matchScore: number;
  expiresAt: string;
  triageStatus: DirectTriageStatus;
  recipientName: string | null;
  recipientRole: string | null;
  recipientEmail: string | null;
  emailVerified: boolean;
  pitchUrl: string | null;
  draftSubject: string | null;
  draftBody: string | null;
  followupStage: number;
  outboxStatus: DirectOutboxStatus;
  pageOpenedAt: string | null;
  sentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DirectPulseEvent {
  id: string;
  type: 'page_opened' | 'sent' | 'replied' | 'bounced';
  companyName: string;
  targetRole: string;
  timestamp: string;
  detail: string;
}

export interface DirectStatsSummary {
  sentToday: number;
  dailyCap: number;
  totalSent: number;
  totalOpened: number;
  totalReplied: number;
  totalBounced: number;
  openRate: number;
  replyRate: number;
  bounceRate: number;
}

function id(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

export function getDirectProfile(db: Db): DirectProfileRecord {
  const row = db.prepare('SELECT * FROM direct_profile WHERE id = 1').get() as Record<string, unknown> | undefined;
  if (!row) {
    const vp = loadVoiceProfile();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO direct_profile (id, voice_samples_json, banned_words_json, send_mode, daily_cap, updated_at)
       VALUES (1, ?, ?, 'approve_each', 10, ?)`,
    ).run(JSON.stringify(vp.samples), JSON.stringify(vp.neverUseWords), now);
    return {
      voiceSamples: vp.samples,
      bannedWords: vp.neverUseWords,
      sendMode: 'approve_each',
      dailyCap: 10,
      updatedAt: now,
    };
  }
  return {
    voiceSamples: JSON.parse(String(row.voice_samples_json ?? '[]')) as string[],
    bannedWords: JSON.parse(String(row.banned_words_json ?? '[]')) as string[],
    sendMode: row.send_mode as DirectSendMode,
    dailyCap: Number(row.daily_cap ?? 10),
    updatedAt: String(row.updated_at),
  };
}

export function updateDirectProfile(
  db: Db,
  input: {
    voiceSamples?: string[];
    bannedWords?: string[];
    sendMode?: DirectSendMode;
    dailyCap?: number;
  },
): DirectProfileRecord {
  const current = getDirectProfile(db);
  const now = new Date().toISOString();
  const next: DirectProfileRecord = {
    voiceSamples: input.voiceSamples ?? current.voiceSamples,
    bannedWords: input.bannedWords ?? current.bannedWords,
    sendMode: input.sendMode ?? current.sendMode,
    dailyCap:
      typeof input.dailyCap === 'number' ? Math.max(1, Math.min(50, Math.round(input.dailyCap))) : current.dailyCap,
    updatedAt: now,
  };
  db.prepare(
    `UPDATE direct_profile
     SET voice_samples_json = ?, banned_words_json = ?, send_mode = ?, daily_cap = ?, updated_at = ?
     WHERE id = 1`,
  ).run(JSON.stringify(next.voiceSamples), JSON.stringify(next.bannedWords), next.sendMode, next.dailyCap, now);
  return next;
}

function rowToDirectItem(r: Record<string, unknown>): DirectQueueItem {
  return {
    id: String(r.id),
    jobId: (r.job_id as string | null) ?? null,
    signalId: (r.signal_id as string | null) ?? null,
    companyName: String(r.company_name),
    companyDomain: (r.company_domain as string | null) ?? null,
    targetRole: String(r.target_role),
    signalSource: String(r.signal_source ?? 'ats'),
    matchScore: Number(r.match_score ?? 80),
    expiresAt: String(r.expires_at),
    triageStatus: r.triage_status as DirectTriageStatus,
    recipientName: (r.recipient_name as string | null) ?? null,
    recipientRole: (r.recipient_role as string | null) ?? null,
    recipientEmail: (r.recipient_email as string | null) ?? null,
    emailVerified: r.email_verified === 1,
    pitchUrl: (r.pitch_url as string | null) ?? null,
    draftSubject: (r.draft_subject as string | null) ?? null,
    draftBody: (r.draft_body as string | null) ?? null,
    followupStage: Number(r.followup_stage ?? 0),
    outboxStatus: r.outbox_status as DirectOutboxStatus,
    pageOpenedAt: (r.page_opened_at as string | null) ?? null,
    sentAt: (r.sent_at as string | null) ?? null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

/**
 * Expires stale PENDING items whose 48h TTL has passed, and syncs active signals & fresh open jobs into direct_queue.
 */
export function syncDirectFeed(db: Db, now = new Date()): { expiredCount: number; addedCount: number } {
  const iso = now.toISOString();
  const expired = db
    .prepare(
      "UPDATE direct_queue SET triage_status = 'EXPIRED', updated_at = ? WHERE triage_status = 'PENDING' AND expires_at <= ?",
    )
    .run(iso, iso);

  let addedCount = 0;
  const insert = db.prepare(`
    INSERT INTO direct_queue (
      id, job_id, signal_id, company_name, company_domain, target_role, signal_source, match_score,
      expires_at, triage_status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)
  `);

  db.transaction(() => {
    const signals = listHiringSignals(db, { includeArchived: false });
    for (const sig of signals) {
      if (sig.expiresAt <= iso) continue;
      const exists = db.prepare('SELECT id FROM direct_queue WHERE signal_id = ?').get(sig.id);
      if (exists) continue;
      insert.run(
        id('dq'),
        null,
        sig.id,
        sig.companyName,
        sig.companyDomain,
        sig.inferredRoles[0] ?? sig.title,
        sig.signalSource,
        sig.score,
        sig.expiresAt,
        iso,
        iso,
      );
      addedCount += 1;
    }

    const openJobs = db
      .prepare(
        `SELECT id, employer, title, posting_url, apply_url, expires_at
         FROM jobs
         WHERE status = 'OPEN' AND duplicate_of IS NULL
         ORDER BY first_seen_at DESC
         LIMIT 25`,
      )
      .all() as Array<{
      id: string;
      employer: string;
      title: string;
      posting_url: string | null;
      apply_url: string | null;
      expires_at: string | null;
    }>;

    for (const j of openJobs) {
      const expiresAt = j.expires_at ?? computeExpiresAt(now, 48);
      if (expiresAt <= iso) continue;
      const exists = db.prepare('SELECT id FROM direct_queue WHERE job_id = ?').get(j.id);
      if (exists) continue;
      let domain: string | null = null;
      const url = j.posting_url ?? j.apply_url;
      if (url) {
        try {
          domain = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
        } catch {
          domain = null;
        }
      }
      insert.run(id('dq'), j.id, null, j.employer, domain, j.title, 'ats', 82, expiresAt, iso, iso);
      addedCount += 1;
    }
  })();

  return { expiredCount: expired.changes, addedCount };
}

export function listDirectFeed(db: Db, now = new Date()): DirectQueueItem[] {
  syncDirectFeed(db, now);
  const iso = now.toISOString();
  const rows = db
    .prepare(
      `SELECT * FROM direct_queue
       WHERE triage_status = 'PENDING' AND expires_at > ?
       ORDER BY match_score DESC, expires_at ASC`,
    )
    .all(iso) as Array<Record<string, unknown>>;
  return rows.map(rowToDirectItem);
}

export function listDirectByTriage(db: Db, triageStatus: DirectTriageStatus): DirectQueueItem[] {
  const rows = db
    .prepare('SELECT * FROM direct_queue WHERE triage_status = ? ORDER BY updated_at DESC')
    .all(triageStatus) as Array<Record<string, unknown>>;
  return rows.map(rowToDirectItem);
}

export function listDirectOutbox(db: Db): DirectQueueItem[] {
  const rows = db
    .prepare(
      `SELECT * FROM direct_queue
       WHERE triage_status = 'STRIKED' AND outbox_status IN ('QUEUED', 'PAUSED', 'SENT', 'REPLIED', 'BOUNCED', 'CANCELLED')
       ORDER BY updated_at DESC`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map(rowToDirectItem);
}

function prepareStrikeDraft(
  db: Db,
  item: DirectQueueItem,
  options: { micrositeDir?: string; now?: Date } = {},
): {
  recipientName: string;
  recipientRole: string;
  recipientEmail: string | null;
  emailVerified: boolean;
  pitchUrl: string | null;
  draftSubject: string;
  draftBody: string;
} {
  const now = options.now ?? new Date();
  const directProf = getDirectProfile(db);
  const profileCtx = loadProfileContext(db);
  const domain = item.companyDomain ?? `${item.companyName.toLowerCase().replace(/[^a-z0-9]+/g, '')}.com`;

  const tier = resolveDecisionMakerTier(item.signalSource === 'funding' ? 30 : 120, domain, item.targetRole);
  const recipientRole = tier.targetTitles[0] ?? 'Hiring Manager';
  const recipientName = `${recipientRole} @ ${item.companyName}`;
  const permuted = permuteEmails('Hiring', 'Lead', domain);
  const recipientEmail = permuted[0]?.email ?? null;

  let pitchUrl = item.pitchUrl;
  if (!pitchUrl && shouldGenerateMicrosite(item.matchScore, item.signalSource)) {
    const generated = generateMicrosite({
      campaignId: item.id,
      companyName: item.companyName,
      targetRole: item.targetRole,
      signalSummary: `${item.targetRole} (${item.signalSource})`,
      signalSource: item.signalSource,
      score: item.matchScore,
      profile: profileCtx,
      baseDir: options.micrositeDir,
    });
    pitchUrl = generated.filePath;
  }

  const drafted = buildVoiceMatchedOutreach({
    companyName: item.companyName,
    targetRole: item.targetRole,
    contactName: recipientRole,
    signalSummary: `${item.targetRole} at ${item.companyName}`,
    profile: profileCtx,
    voiceProfile: {
      samples: directProf.voiceSamples,
      neverUseWords: directProf.bannedWords,
    },
    micrositeUrl: pitchUrl ? `file://${pitchUrl}` : null,
    now,
  });

  return {
    recipientName,
    recipientRole,
    recipientEmail,
    emailVerified: false,
    pitchUrl,
    draftSubject: drafted.subject,
    draftBody: drafted.body,
  };
}

/**
 * Triage action on 48h Feed: STRIKE | SEND_TO_ATS | PASS.
 */
export async function triageDirectItem(
  db: Db,
  itemId: string,
  action: 'STRIKE' | 'SEND_TO_ATS' | 'PASS',
  options: { applications?: ApplicationService; micrositeDir?: string; now?: Date } = {},
): Promise<DirectQueueItem | null> {
  const row = db.prepare('SELECT * FROM direct_queue WHERE id = ?').get(itemId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const item = rowToDirectItem(row);
  const now = options.now ?? new Date();
  const iso = now.toISOString();

  if (action === 'PASS') {
    db.prepare("UPDATE direct_queue SET triage_status = 'PASSED', updated_at = ? WHERE id = ?").run(iso, itemId);
  } else if (action === 'STRIKE') {
    const draft = prepareStrikeDraft(db, item, options);
    db.prepare(
      `UPDATE direct_queue
       SET triage_status = 'STRIKED',
           recipient_name = COALESCE(recipient_name, ?),
           recipient_role = COALESCE(recipient_role, ?),
           recipient_email = COALESCE(recipient_email, ?),
           email_verified = COALESCE(email_verified, ?),
           pitch_url = COALESCE(pitch_url, ?),
           draft_subject = COALESCE(draft_subject, ?),
           draft_body = COALESCE(draft_body, ?),
           outbox_status = 'DRAFT',
           updated_at = ?
       WHERE id = ?`,
    ).run(
      draft.recipientName,
      draft.recipientRole,
      draft.recipientEmail,
      draft.emailVerified ? 1 : 0,
      draft.pitchUrl,
      draft.draftSubject,
      draft.draftBody,
      iso,
      itemId,
    );
  } else if (action === 'SEND_TO_ATS') {
    let jobId = item.jobId;
    if (!jobId) {
      jobId = addManualJob(
        db,
        {
          employer: item.companyName,
          title: item.targetRole,
          location: 'Remote',
          remotePolicy: 'remote',
          description: `Handed off from Direct Strike (${item.signalSource})`,
        },
        now,
      );
      db.prepare('UPDATE direct_queue SET job_id = ? WHERE id = ?').run(jobId, itemId);
    }

    if (options.applications) {
      const existingApp = options.applications.byJob(jobId);
      if (!existingApp) {
        await options.applications.create(jobId, 'direct-strike');
      }
    }
    db.prepare("UPDATE direct_queue SET triage_status = 'SENT_TO_ATS', updated_at = ? WHERE id = ?").run(iso, itemId);
  }

  const updated = db.prepare('SELECT * FROM direct_queue WHERE id = ?').get(itemId) as Record<string, unknown>;
  return rowToDirectItem(updated);
}

/**
 * Classic -> Direct handoff: pushes a Classic Workspace job straight into /direct/review as STRIKED.
 */
export function handoffJobToDirectStrike(
  db: Db,
  jobId: string,
  options: { matchScore?: number; micrositeDir?: string; now?: Date } = {},
): DirectQueueItem | null {
  const job = db
    .prepare('SELECT id, employer, title, posting_url, apply_url, expires_at FROM jobs WHERE id = ?')
    .get(jobId) as
    | {
        id: string;
        employer: string;
        title: string;
        posting_url: string | null;
        apply_url: string | null;
        expires_at: string | null;
      }
    | undefined;
  if (!job) return null;

  const now = options.now ?? new Date();
  const iso = now.toISOString();
  let domain: string | null = null;
  const url = job.posting_url ?? job.apply_url;
  if (url) {
    try {
      domain = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    } catch {
      domain = null;
    }
  }

  let existing = db.prepare('SELECT * FROM direct_queue WHERE job_id = ?').get(jobId) as
    | Record<string, unknown>
    | undefined;

  let itemId: string;
  if (!existing) {
    itemId = id('dq');
    const expiresAt = job.expires_at ?? computeExpiresAt(now, 48);
    db.prepare(
      `INSERT INTO direct_queue (
        id, job_id, signal_id, company_name, company_domain, target_role, signal_source, match_score,
        expires_at, triage_status, created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, 'ats', ?, ?, 'PENDING', ?, ?)`,
    ).run(itemId, job.id, job.employer, domain, job.title, options.matchScore ?? 85, expiresAt, iso, iso);
    existing = db.prepare('SELECT * FROM direct_queue WHERE id = ?').get(itemId) as Record<string, unknown>;
  } else {
    itemId = String(existing.id);
  }

  const item = rowToDirectItem(existing);
  const draft = prepareStrikeDraft(db, item, options);

  db.prepare(
    `UPDATE direct_queue
     SET triage_status = 'STRIKED',
         recipient_name = COALESCE(recipient_name, ?),
         recipient_role = COALESCE(recipient_role, ?),
         recipient_email = COALESCE(recipient_email, ?),
         pitch_url = COALESCE(pitch_url, ?),
         draft_subject = COALESCE(draft_subject, ?),
         draft_body = COALESCE(draft_body, ?),
         outbox_status = 'DRAFT',
         updated_at = ?
     WHERE id = ?`,
  ).run(
    draft.recipientName,
    draft.recipientRole,
    draft.recipientEmail,
    draft.pitchUrl,
    draft.draftSubject,
    draft.draftBody,
    iso,
    itemId,
  );

  return rowToDirectItem(db.prepare('SELECT * FROM direct_queue WHERE id = ?').get(itemId) as Record<string, unknown>);
}

/**
 * Approves a Pitch Review draft (enforcing <= 110 words & zero banned words) and queues/sends per daily_cap.
 */
export function approveAndQueueDirectItem(
  db: Db,
  itemId: string,
  input: { draftSubject?: string; draftBody?: string; recipientEmail?: string | null },
  now = new Date(),
): { ok: true; item: DirectQueueItem } | { ok: false; error: string } {
  const row = db.prepare('SELECT * FROM direct_queue WHERE id = ?').get(itemId) as Record<string, unknown> | undefined;
  if (!row) return { ok: false, error: 'Item not found.' };

  const current = rowToDirectItem(row);
  const subject = (input.draftSubject ?? current.draftSubject ?? '').trim();
  const body = (input.draftBody ?? current.draftBody ?? '').trim();
  const recipientEmail = input.recipientEmail !== undefined ? input.recipientEmail : current.recipientEmail;

  const lint = lintOutreachDraft(subject, body, { maxBodyWords: 110, requireProofOfWork: false });
  if (lint.bodyWordCount > 110) {
    return { ok: false, error: `Draft body is ${lint.bodyWordCount} words (max 110 words).` };
  }

  const prof = getDirectProfile(db);
  const bodyLower = body.toLowerCase();
  const bannedHit = prof.bannedWords.find(
    (w) => w.trim() && new RegExp(`\\b${w.trim().toLowerCase()}\\b`, 'i').test(bodyLower),
  );
  if (bannedHit) {
    return { ok: false, error: `Draft contains banned word: "${bannedHit}".` };
  }

  const iso = now.toISOString();
  db.prepare(
    `UPDATE direct_queue
     SET draft_subject = ?, draft_body = ?, recipient_email = ?, outbox_status = 'QUEUED', updated_at = ?
     WHERE id = ?`,
  ).run(subject, body, recipientEmail, iso, itemId);

  const updated = rowToDirectItem(
    db.prepare('SELECT * FROM direct_queue WHERE id = ?').get(itemId) as Record<string, unknown>,
  );
  return { ok: true, item: updated };
}

/**
 * Dispatches QUEUED items from the Direct Outbox respecting daily_cap (default 10/day).
 */
export function dispatchDirectOutbox(db: Db, now = new Date()): { sentIds: string[]; remainingCap: number } {
  const prof = getDirectProfile(db);
  const today = now.toISOString().slice(0, 10);
  const sentTodayRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM direct_queue WHERE outbox_status = 'SENT' AND substr(sent_at, 1, 10) = ?")
    .get(today) as { cnt: number };
  let remainingCap = Math.max(0, prof.dailyCap - (sentTodayRow?.cnt ?? 0));

  const queued = db
    .prepare("SELECT * FROM direct_queue WHERE outbox_status = 'QUEUED' ORDER BY match_score DESC, updated_at ASC")
    .all() as Array<Record<string, unknown>>;

  const sentIds: string[] = [];
  const iso = now.toISOString();
  for (const row of queued) {
    if (remainingCap <= 0) break;
    const item = rowToDirectItem(row);
    db.prepare(
      "UPDATE direct_queue SET outbox_status = 'SENT', sent_at = ?, followup_stage = 1, updated_at = ? WHERE id = ?",
    ).run(iso, iso, item.id);
    remainingCap -= 1;
    sentIds.push(item.id);
  }

  return { sentIds, remainingCap };
}

export function updateDirectThreadStatus(
  db: Db,
  itemId: string,
  action: 'pause' | 'resume' | 'cancel',
  now = new Date(),
): DirectQueueItem | null {
  const nextStatus: DirectOutboxStatus = action === 'pause' ? 'PAUSED' : action === 'resume' ? 'QUEUED' : 'CANCELLED';
  const info = db
    .prepare('UPDATE direct_queue SET outbox_status = ?, updated_at = ? WHERE id = ?')
    .run(nextStatus, now.toISOString(), itemId);
  if (info.changes === 0) return null;
  return rowToDirectItem(db.prepare('SELECT * FROM direct_queue WHERE id = ?').get(itemId) as Record<string, unknown>);
}

export function getDirectPulseAndStats(
  db: Db,
  now = new Date(),
): {
  events: DirectPulseEvent[];
  stats: DirectStatsSummary;
} {
  const prof = getDirectProfile(db);
  const today = now.toISOString().slice(0, 10);
  const rows = db
    .prepare("SELECT * FROM direct_queue WHERE triage_status = 'STRIKED' ORDER BY updated_at DESC")
    .all() as Array<Record<string, unknown>>;
  const items = rows.map(rowToDirectItem);

  const sentToday = items.filter((i) => i.sentAt?.startsWith(today)).length;
  const sentItems = items.filter((i) => ['SENT', 'REPLIED', 'BOUNCED'].includes(i.outboxStatus) || i.sentAt !== null);
  const totalSent = sentItems.length;
  const totalOpened = items.filter((i) => i.pageOpenedAt !== null).length;
  const totalReplied = items.filter((i) => i.outboxStatus === 'REPLIED').length;
  const totalBounced = items.filter((i) => i.outboxStatus === 'BOUNCED').length;

  const denom = totalSent > 0 ? totalSent : 1;
  const events: DirectPulseEvent[] = [];
  for (const item of items) {
    if (item.pageOpenedAt) {
      events.push({
        id: `${item.id}-open`,
        type: 'page_opened',
        companyName: item.companyName,
        targetRole: item.targetRole,
        timestamp: item.pageOpenedAt,
        detail: `${item.companyName} opened pitch microsite`,
      });
    }
    if (item.sentAt) {
      events.push({
        id: `${item.id}-sent`,
        type: 'sent',
        companyName: item.companyName,
        targetRole: item.targetRole,
        timestamp: item.sentAt,
        detail: `Sent outreach to ${item.recipientEmail ?? item.recipientRole ?? item.companyName}`,
      });
    }
    if (item.outboxStatus === 'REPLIED') {
      events.push({
        id: `${item.id}-replied`,
        type: 'replied',
        companyName: item.companyName,
        targetRole: item.targetRole,
        timestamp: item.updatedAt,
        detail: `Reply received from ${item.companyName}`,
      });
    }
  }
  events.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  return {
    events,
    stats: {
      sentToday,
      dailyCap: prof.dailyCap,
      totalSent,
      totalOpened,
      totalReplied,
      totalBounced,
      openRate: totalSent > 0 ? Math.round((totalOpened / denom) * 1000) / 10 : 0,
      replyRate: totalSent > 0 ? Math.round((totalReplied / denom) * 1000) / 10 : 0,
      bounceRate: totalSent > 0 ? Math.round((totalBounced / denom) * 1000) / 10 : 0,
    },
  };
}
