import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadProfileContext, type RecruiterProfileContext } from '../career/recruiter-scorer.js';
import { appPaths } from '../core/paths.js';
import type { SignalSource } from '../signals/ingestor.js';
import type { Db } from '../store/db.js';
import { getSettings } from '../store/settings.js';
import { lintOutreachDraft } from './linter.js';
import { generateMicrosite, shouldGenerateMicrosite } from './microsite-gen.js';

export type SendingMode = 'approve_each' | 'hybrid' | 'full_autopilot';
export type CampaignStatus = 'DRAFT' | 'QUEUED' | 'SENT' | 'REPLIED' | 'BOUNCED' | 'CANCELLED';

export const WEEKDAY_MORNING_SEND_CAP = 10;

export interface VoiceProfile {
  samples: string[];
  neverUseWords: string[];
}

export interface ScheduledFollowUp {
  day: 3 | 5 | 7;
  scheduledAt: string;
  subject: string;
  body: string;
  status: 'SCHEDULED' | 'SENT' | 'CANCELLED';
}

export interface OutreachCampaignRecord {
  id: string;
  signalId: string | null;
  signalSource: SignalSource;
  templateType: string;
  companyName: string;
  companyDomain: string | null;
  targetRole: string;
  contactName: string | null;
  contactTitle: string | null;
  contactEmail: string | null;
  emailVerified: boolean;
  sendingMode: SendingMode;
  status: CampaignStatus;
  subject: string;
  body: string;
  followups: ScheduledFollowUp[];
  micrositePath: string | null;
  pageOpenedAt: string | null;
  repliedAt: string | null;
  bouncedAt: string | null;
  sentAt: string | null;
  createdAt: string;
}

export interface OutreachBreakdownRow {
  key: string;
  total: number;
  sent: number;
  opened: number;
  replied: number;
  bounced: number;
  openRate: number;
  replyRate: number;
  bounceRate: number;
}

export interface OutreachStatsReport {
  totals: OutreachBreakdownRow;
  bySignalSource: OutreachBreakdownRow[];
  byTemplateType: OutreachBreakdownRow[];
}

function id(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

export function loadVoiceProfile(profileJsonPath?: string): VoiceProfile {
  const candidates = [
    profileJsonPath,
    path.join(appPaths().home, 'profile.json'),
    path.join(process.cwd(), 'profile.json'),
  ].filter((p): p is string => Boolean(p));

  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
        const vp = (raw.voice_profile ?? raw.voiceProfile ?? {}) as Record<string, unknown>;
        const samples = Array.isArray(vp.samples) ? vp.samples.map(String).filter(Boolean) : [];
        const neverUseWords = Array.isArray(vp.never_use_words)
          ? vp.never_use_words.map(String).filter(Boolean)
          : Array.isArray(vp.neverUseWords)
            ? vp.neverUseWords.map(String).filter(Boolean)
            : [];
        return { samples, neverUseWords };
      }
    } catch {
      /* ignore */
    }
  }

  return { samples: [], neverUseWords: [] };
}

export function loadSendingMode(db?: Db | null, configJsonPath?: string): SendingMode {
  const candidates = [
    configJsonPath,
    path.join(appPaths().home, 'config.json'),
    path.join(process.cwd(), 'config.json'),
  ].filter((p): p is string => Boolean(p));

  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
        const mode = raw.sending_mode ?? raw.sendingMode;
        if (mode === 'approve_each' || mode === 'hybrid' || mode === 'full_autopilot') {
          return mode;
        }
      }
    } catch {
      /* ignore */
    }
  }

  if (db) {
    try {
      const settings = getSettings(db);
      const mode = settings['outreach.sendingMode'];
      if (mode === 'approve_each' || mode === 'hybrid' || mode === 'full_autopilot') {
        return mode;
      }
    } catch {
      /* ignore */
    }
  }

  return 'approve_each';
}

function scrubNeverUseWords(text: string, neverUseWords: string[]): string {
  let out = text;
  for (const word of neverUseWords) {
    if (!word.trim()) continue;
    const re = new RegExp(`\\b${word.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi');
    out = out
      .replace(re, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }
  return out;
}

function addDaysIso(base: Date, days: number): string {
  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

export function buildVoiceMatchedOutreach(input: {
  companyName: string;
  targetRole: string;
  contactName?: string | null;
  signalSummary: string;
  profile: RecruiterProfileContext;
  voiceProfile: VoiceProfile;
  micrositeUrl?: string | null;
  now?: Date;
}): {
  subject: string;
  body: string;
  followups: ScheduledFollowUp[];
  lintPassed: boolean;
} {
  const now = input.now ?? new Date();
  const greeting = input.contactName ? `Hi ${input.contactName.split(/\s+/)[0]},` : 'Hi there,';
  const topBullet =
    input.profile.experience?.flatMap((e) => e.bullets ?? []).find((b) => /\d/.test(b)) ??
    `Shipping production ${input.targetRole} systems`;
  const micrositeLine = input.micrositeUrl
    ? `\n\nBuilt a quick 1-page breakdown for ${input.companyName}: ${input.micrositeUrl}`
    : '';

  const rawSubject = `${input.targetRole} at ${input.companyName}`;
  const rawBody = [
    greeting,
    '',
    `Noticed ${input.companyName}'s momentum (${input.signalSummary.slice(0, 120)}).`,
    `Relevant background: ${topBullet}.`,
    `Would love to share how I can help on ${input.targetRole}.${micrositeLine}`,
    '',
    input.profile.fullName || 'Best,',
  ].join('\n');

  const subject = scrubNeverUseWords(rawSubject, input.voiceProfile.neverUseWords);
  const body = scrubNeverUseWords(rawBody, input.voiceProfile.neverUseWords);

  const followups: ScheduledFollowUp[] = [
    {
      day: 3,
      scheduledAt: addDaysIso(now, 3),
      subject: `Re: ${subject}`,
      body: scrubNeverUseWords(
        `${greeting} bumping this briefly in case it got buried — happy to send a 2-minute walkthrough on ${input.targetRole}.`,
        input.voiceProfile.neverUseWords,
      ),
      status: 'SCHEDULED',
    },
    {
      day: 5,
      scheduledAt: addDaysIso(now, 5),
      subject: `Re: ${subject}`,
      body: scrubNeverUseWords(
        `${greeting} one quick note: ${topBullet}. Worth a 10-minute chat this week?`,
        input.voiceProfile.neverUseWords,
      ),
      status: 'SCHEDULED',
    },
    {
      day: 7,
      scheduledAt: addDaysIso(now, 7),
      subject: `Re: ${subject}`,
      body: scrubNeverUseWords(
        `${greeting} closing the loop on this — if ${input.targetRole} is on the roadmap later, feel free to reach out anytime.`,
        input.voiceProfile.neverUseWords,
      ),
      status: 'SCHEDULED',
    },
  ];

  const lint = lintOutreachDraft(subject, body);
  return {
    subject,
    body,
    followups,
    lintPassed: lint.passed,
  };
}

export function createOutreachCampaign(
  db: Db,
  input: {
    signalId?: string | null;
    signalSource?: SignalSource;
    templateType?: string;
    companyName: string;
    companyDomain?: string | null;
    targetRole: string;
    signalSummary?: string;
    score?: number;
    contactName?: string | null;
    contactTitle?: string | null;
    contactEmail?: string | null;
    emailVerified?: boolean;
    sendingMode?: SendingMode;
    profile?: RecruiterProfileContext;
    voiceProfile?: VoiceProfile;
    micrositeDir?: string;
    now?: Date;
  },
): OutreachCampaignRecord {
  const now = input.now ?? new Date();
  const campaignId = id('camp');
  const signalSource = input.signalSource ?? 'ats';
  const templateType = input.templateType ?? 'cold_outreach';
  const sendingMode = input.sendingMode ?? loadSendingMode(db);
  const profile = input.profile ?? loadProfileContext(db);
  const voiceProfile = input.voiceProfile ?? loadVoiceProfile();
  const score = input.score ?? 80;

  let micrositePath: string | null = null;
  if (shouldGenerateMicrosite(score, signalSource)) {
    const settings = getSettings(db);
    const webhookUrl =
      typeof settings['outreach.micrositeWebhookUrl'] === 'string' ? settings['outreach.micrositeWebhookUrl'] : null;
    const generated = generateMicrosite({
      campaignId,
      companyName: input.companyName,
      targetRole: input.targetRole,
      signalSummary: input.signalSummary ?? `${input.targetRole} opening`,
      signalSource,
      score,
      profile,
      webhookUrl,
      baseDir: input.micrositeDir,
    });
    micrositePath = generated.filePath;
  }

  const drafted = buildVoiceMatchedOutreach({
    companyName: input.companyName,
    targetRole: input.targetRole,
    contactName: input.contactName,
    signalSummary: input.signalSummary ?? `${input.targetRole} at ${input.companyName}`,
    profile,
    voiceProfile,
    micrositeUrl: micrositePath ? `file://${micrositePath}` : null,
    now,
  });

  const createdAt = now.toISOString();
  db.prepare(`
    INSERT INTO outreach_campaigns (
      id, signal_id, signal_source, template_type, company_name, company_domain, target_role,
      contact_name, contact_title, contact_email, email_verified, score, sending_mode, status,
      subject, body, followups_json, microsite_path, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?)
  `).run(
    campaignId,
    input.signalId ?? null,
    signalSource,
    templateType,
    input.companyName,
    input.companyDomain ?? null,
    input.targetRole,
    input.contactName ?? null,
    input.contactTitle ?? null,
    input.contactEmail ?? null,
    input.emailVerified ? 1 : 0,
    score,
    sendingMode,
    drafted.subject,
    drafted.body,
    JSON.stringify(drafted.followups),
    micrositePath,
    createdAt,
  );

  return getOutreachCampaign(db, campaignId)!;
}

function rowToCampaign(r: Record<string, unknown>): OutreachCampaignRecord {
  return {
    id: String(r.id),
    signalId: (r.signal_id as string | null) ?? null,
    signalSource: r.signal_source as SignalSource,
    templateType: String(r.template_type),
    companyName: String(r.company_name),
    companyDomain: (r.company_domain as string | null) ?? null,
    targetRole: String(r.target_role),
    contactName: (r.contact_name as string | null) ?? null,
    contactTitle: (r.contact_title as string | null) ?? null,
    contactEmail: (r.contact_email as string | null) ?? null,
    emailVerified: r.email_verified === 1,
    sendingMode: r.sending_mode as SendingMode,
    status: r.status as CampaignStatus,
    subject: String(r.subject),
    body: String(r.body),
    followups: JSON.parse(String(r.followups_json ?? '[]')) as ScheduledFollowUp[],
    micrositePath: (r.microsite_path as string | null) ?? null,
    pageOpenedAt: (r.page_opened_at as string | null) ?? null,
    repliedAt: (r.replied_at as string | null) ?? null,
    bouncedAt: (r.bounced_at as string | null) ?? null,
    sentAt: (r.sent_at as string | null) ?? null,
    createdAt: String(r.created_at),
  };
}

export function getOutreachCampaign(db: Db, campaignId: string): OutreachCampaignRecord | null {
  const row = db.prepare('SELECT * FROM outreach_campaigns WHERE id = ?').get(campaignId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToCampaign(row) : null;
}

export function listOutreachCampaigns(db: Db): OutreachCampaignRecord[] {
  const rows = db.prepare('SELECT * FROM outreach_campaigns ORDER BY created_at DESC').all() as Array<
    Record<string, unknown>
  >;
  return rows.map(rowToCampaign);
}

/**
 * Dispatches campaigns according to sending_mode:
 * - approve_each: stays in DRAFT/QUEUED for manual 1-click send
 * - hybrid: auto-sends verified contacts with score >= 88 (capped at 10/weekday morning); queues rest
 * - full_autopilot: sends up to 10/weekday morning to email_verified addresses only
 */
export function dispatchCampaigns(
  db: Db,
  options: {
    sendingMode?: SendingMode;
    now?: Date;
    sendFn?: (campaign: OutreachCampaignRecord) => boolean;
  } = {},
): { sentIds: string[]; queuedIds: string[]; skippedIds: string[] } {
  const now = options.now ?? new Date();
  const mode = options.sendingMode ?? loadSendingMode(db);
  const today = now.toISOString().slice(0, 10);
  const dayOfWeek = now.getUTCDay(); // 0=Sun, 6=Sat
  const isWeekday = dayOfWeek >= 1 && dayOfWeek <= 5;

  const sentTodayRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM outreach_campaigns WHERE status = 'SENT' AND substr(sent_at, 1, 10) = ?")
    .get(today) as { cnt: number };
  let remainingCap = Math.max(0, WEEKDAY_MORNING_SEND_CAP - (sentTodayRow?.cnt ?? 0));

  const drafts = db
    .prepare(
      `SELECT c.*, COALESCE(s.score, c.score, 80) AS signal_score
       FROM outreach_campaigns c
       LEFT JOIN hiring_signals s ON s.id = c.signal_id
       WHERE c.status IN ('DRAFT', 'QUEUED')
       ORDER BY signal_score DESC, c.created_at ASC`,
    )
    .all() as Array<Record<string, unknown>>;

  const sentIds: string[] = [];
  const queuedIds: string[] = [];
  const skippedIds: string[] = [];

  for (const row of drafts) {
    const camp = rowToCampaign(row);
    const score = Number(row.signal_score ?? 80);

    if (mode === 'approve_each') {
      if (camp.status === 'DRAFT') {
        db.prepare("UPDATE outreach_campaigns SET status = 'QUEUED' WHERE id = ?").run(camp.id);
      }
      queuedIds.push(camp.id);
      continue;
    }

    if (!isWeekday || remainingCap <= 0) {
      db.prepare("UPDATE outreach_campaigns SET status = 'QUEUED' WHERE id = ?").run(camp.id);
      queuedIds.push(camp.id);
      continue;
    }

    const eligibleHybrid = mode === 'hybrid' && camp.emailVerified && Boolean(camp.contactEmail) && score >= 88;
    const eligibleAutopilot = mode === 'full_autopilot' && camp.emailVerified && Boolean(camp.contactEmail);

    if (eligibleHybrid || eligibleAutopilot) {
      const ok = options.sendFn ? options.sendFn(camp) : true;
      if (ok) {
        db.prepare("UPDATE outreach_campaigns SET status = 'SENT', sent_at = ? WHERE id = ?").run(
          now.toISOString(),
          camp.id,
        );
        remainingCap -= 1;
        sentIds.push(camp.id);
        continue;
      }
    }

    if (mode === 'hybrid') {
      db.prepare("UPDATE outreach_campaigns SET status = 'QUEUED' WHERE id = ?").run(camp.id);
      queuedIds.push(camp.id);
    } else {
      skippedIds.push(camp.id);
    }
  }

  return { sentIds, queuedIds, skippedIds };
}

/**
 * Cancels scheduled Day 3/5/7 follow-ups immediately when a reply or bounce is detected via IMAP/Gmail.
 */
export function processImapRepliesAndBounces(
  db: Db,
  messages: Array<{ from: string; subject: string; body?: string; isBounce?: boolean }>,
  now = new Date(),
): { repliesDetected: number; bouncesDetected: number; updatedCampaignIds: string[] } {
  const activeCampaigns = db
    .prepare("SELECT * FROM outreach_campaigns WHERE status IN ('SENT', 'QUEUED') AND contact_email IS NOT NULL")
    .all() as Array<Record<string, unknown>>;

  let repliesDetected = 0;
  let bouncesDetected = 0;
  const updatedCampaignIds: string[] = [];
  const at = now.toISOString();

  for (const row of activeCampaigns) {
    const camp = rowToCampaign(row);
    const contactEmail = (camp.contactEmail ?? '').toLowerCase();
    if (!contactEmail) continue;

    const match = messages.find((m) => {
      const fromLower = m.from.toLowerCase();
      const bodyLower = (m.body ?? '').toLowerCase();
      const subjLower = m.subject.toLowerCase();
      const isFromContact = fromLower.includes(contactEmail);
      const isBounceForContact =
        (Boolean(m.isBounce) ||
          /mailer-daemon|postmaster/i.test(fromLower) ||
          /delivery status notification|undeliverable|address not found|550\s/i.test(`${subjLower} ${bodyLower}`)) &&
        bodyLower.includes(contactEmail);
      return isFromContact || isBounceForContact;
    });

    if (!match) continue;

    const isBounce =
      Boolean(match.isBounce) ||
      /mailer-daemon|postmaster/i.test(match.from) ||
      /delivery status notification|undeliverable|address not found|550\s/i.test(
        `${match.subject} ${match.body ?? ''}`,
      );

    const cancelledFollowups = camp.followups.map((f) =>
      f.status === 'SCHEDULED' ? { ...f, status: 'CANCELLED' as const } : f,
    );

    if (isBounce) {
      db.prepare(
        "UPDATE outreach_campaigns SET status = 'BOUNCED', bounced_at = ?, followups_json = ? WHERE id = ?",
      ).run(at, JSON.stringify(cancelledFollowups), camp.id);
      bouncesDetected += 1;
    } else {
      db.prepare(
        "UPDATE outreach_campaigns SET status = 'REPLIED', replied_at = ?, followups_json = ? WHERE id = ?",
      ).run(at, JSON.stringify(cancelledFollowups), camp.id);
      repliesDetected += 1;
    }
    updatedCampaignIds.push(camp.id);
  }

  return { repliesDetected, bouncesDetected, updatedCampaignIds };
}

/**
 * Logs page_opened_at on outreach_campaigns and records a local notification in assistant_activity_ledger.
 */
export function recordMicrositeOpen(db: Db, campaignId: string, now = new Date()): boolean {
  const at = now.toISOString();
  const info = db
    .prepare('UPDATE outreach_campaigns SET page_opened_at = COALESCE(page_opened_at, ?) WHERE id = ?')
    .run(at, campaignId);
  if (info.changes === 0) return false;

  try {
    const camp = getOutreachCampaign(db, campaignId);
    if (camp) {
      db.prepare(
        `INSERT INTO assistant_activity_ledger (id, actor, action, target_type, target_id, summary, created_at)
         VALUES (?, 'microsite', 'page_opened', 'outreach_campaign', ?, ?, ?)`,
      ).run(id('act'), campaignId, `${camp.companyName} opened pitch microsite for ${camp.targetRole}.`, at);
    }
  } catch {
    /* ignore if ledger table unavailable */
  }
  return true;
}

function buildBreakdown(key: string, rows: OutreachCampaignRecord[]): OutreachBreakdownRow {
  const total = rows.length;
  const sentRows = rows.filter((r) => ['SENT', 'REPLIED', 'BOUNCED'].includes(r.status) || r.sentAt !== null);
  const sent = sentRows.length;
  const opened = rows.filter((r) => r.pageOpenedAt !== null).length;
  const replied = rows.filter((r) => r.status === 'REPLIED' || r.repliedAt !== null).length;
  const bounced = rows.filter((r) => r.status === 'BOUNCED' || r.bouncedAt !== null).length;

  const denom = sent > 0 ? sent : total > 0 ? total : 1;
  return {
    key,
    total,
    sent,
    opened,
    replied,
    bounced,
    openRate: Math.round((opened / denom) * 1000) / 10,
    replyRate: Math.round((replied / denom) * 1000) / 10,
    bounceRate: Math.round((bounced / denom) * 1000) / 10,
  };
}

/**
 * Closed-loop outreach evals broken down by signal_source and template_type.
 */
export function computeOutreachStats(db: Db): OutreachStatsReport {
  const all = listOutreachCampaigns(db);
  const bySourceMap = new Map<string, OutreachCampaignRecord[]>();
  const byTemplateMap = new Map<string, OutreachCampaignRecord[]>();

  for (const c of all) {
    const sList = bySourceMap.get(c.signalSource) ?? [];
    sList.push(c);
    bySourceMap.set(c.signalSource, sList);

    const tList = byTemplateMap.get(c.templateType) ?? [];
    tList.push(c);
    byTemplateMap.set(c.templateType, tList);
  }

  return {
    totals: buildBreakdown('all', all),
    bySignalSource: [...bySourceMap.entries()].map(([k, list]) => buildBreakdown(k, list)),
    byTemplateType: [...byTemplateMap.entries()].map(([k, list]) => buildBreakdown(k, list)),
  };
}
