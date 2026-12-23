import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../api';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Textarea } from '../../components/ui/textarea';
import { cn } from '../../helpers/cn';
import { Link } from '../../router';

export type DirectTab = 'setup' | 'feed' | 'review' | 'outbox' | 'pulse';

interface DirectProfile {
  voiceSamples: string[];
  bannedWords: string[];
  sendMode: 'approve_each' | 'hybrid' | 'autopilot';
  dailyCap: number;
}

interface DirectQueueItem {
  id: string;
  jobId: string | null;
  signalId: string | null;
  companyName: string;
  companyDomain: string | null;
  targetRole: string;
  signalSource: string;
  matchScore: number;
  expiresAt: string;
  triageStatus: string;
  recipientName: string | null;
  recipientRole: string | null;
  recipientEmail: string | null;
  emailVerified: boolean;
  pitchUrl: string | null;
  draftSubject: string | null;
  draftBody: string | null;
  followupStage: number;
  outboxStatus: string;
  pageOpenedAt: string | null;
  sentAt: string | null;
}

interface PulseEvent {
  id: string;
  type: string;
  companyName: string;
  targetRole: string;
  timestamp: string;
  detail: string;
}

interface DirectStats {
  sentToday: number;
  dailyCap: number;
  totalSent: number;
  totalOpened: number;
  totalReplied: number;
  openRate: number;
  replyRate: number;
}

const STEPS: { id: DirectTab; label: string; href: string }[] = [
  { id: 'setup', label: '1. Setup', href: '/direct/setup' },
  { id: 'feed', label: '2. 48h Feed', href: '/direct/feed' },
  { id: 'review', label: '3. Pitch Review', href: '/direct/review' },
  { id: 'outbox', label: '4. Outbox & Cadence', href: '/direct/outbox' },
  { id: 'pulse', label: '5. Live Pulse', href: '/direct/pulse' },
];

function formatCountdown(expiresAt: string): string {
  const diffMs = Math.max(0, new Date(expiresAt).getTime() - Date.now());
  const hrs = Math.floor(diffMs / 3_600_000);
  const mins = Math.floor((diffMs % 3_600_000) / 60_000);
  return `${hrs}h ${mins}m left`;
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export function DirectStrike({ tab = 'feed' }: { tab?: DirectTab }) {
  const [profile, setProfile] = useState<DirectProfile | null>(null);
  const [imapConnected, setImapConnected] = useState(false);
  const [imapUsername, setImapUsername] = useState<string | null>(null);
  const [feedItems, setFeedItems] = useState<DirectQueueItem[]>([]);
  const [feedIdx, setFeedIdx] = useState(0);
  const [reviewItems, setReviewItems] = useState<DirectQueueItem[]>([]);
  const [selectedReviewId, setSelectedReviewId] = useState<string | null>(null);
  const [draftSubject, setDraftSubject] = useState('');
  const [draftBody, setDraftBody] = useState('');
  const [recipientEmail, setRecipientEmail] = useState('');
  const [outboxItems, setOutboxItems] = useState<DirectQueueItem[]>([]);
  const [sentToday, setSentToday] = useState(0);
  const [dailyCap, setDailyCap] = useState(10);
  const [pulseEvents, setPulseEvents] = useState<PulseEvent[]>([]);
  const [stats, setStats] = useState<DirectStats | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Setup local state
  const [voiceSamplesText, setVoiceSamplesText] = useState('');
  const [bannedWordsText, setBannedWordsText] = useState('');
  const [sendMode, setSendMode] = useState<'approve_each' | 'hybrid' | 'autopilot'>('approve_each');

  const loadAll = useCallback(async () => {
    try {
      if (tab === 'setup') {
        const res = await api<{ profile: DirectProfile; imapConnected: boolean; imapUsername: string | null }>(
          '/api/direct/profile',
        );
        setProfile(res.profile);
        setImapConnected(res.imapConnected);
        setImapUsername(res.imapUsername);
        setVoiceSamplesText(res.profile.voiceSamples.join('\n---\n'));
        setBannedWordsText(res.profile.bannedWords.join(', '));
        setSendMode(res.profile.sendMode);
      } else if (tab === 'feed') {
        const res = await api<{ items: DirectQueueItem[] }>('/api/direct/feed');
        setFeedItems(res.items);
        setFeedIdx(0);
      } else if (tab === 'review') {
        const [profRes, revRes] = await Promise.all([
          api<{ profile: DirectProfile }>('/api/direct/profile'),
          api<{ items: DirectQueueItem[] }>('/api/direct/review'),
        ]);
        setProfile(profRes.profile);
        setReviewItems(revRes.items);
        if (revRes.items.length > 0) {
          const active = revRes.items.find((i) => i.id === selectedReviewId) ?? revRes.items[0]!;
          setSelectedReviewId(active.id);
          setDraftSubject(active.draftSubject ?? '');
          setDraftBody(active.draftBody ?? '');
          setRecipientEmail(active.recipientEmail ?? '');
        }
      } else if (tab === 'outbox') {
        const res = await api<{ items: DirectQueueItem[]; sentToday: number; dailyCap: number }>('/api/direct/outbox');
        setOutboxItems(res.items);
        setSentToday(res.sentToday);
        setDailyCap(res.dailyCap);
      } else if (tab === 'pulse') {
        const res = await api<{ events: PulseEvent[]; stats: DirectStats }>('/api/direct/pulse');
        setPulseEvents(res.events);
        setStats(res.stats);
      }
    } catch {
      setStatusMessage('Could not load Direct Strike data.');
    }
  }, [tab, selectedReviewId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const activeFeedItem = feedItems[feedIdx] ?? null;

  const handleTriage = useCallback(
    async (action: 'STRIKE' | 'SEND_TO_ATS' | 'PASS') => {
      if (!activeFeedItem) return;
      setStatusMessage(null);
      try {
        await api(`/api/direct/feed/${encodeURIComponent(activeFeedItem.id)}/triage`, {
          method: 'POST',
          body: { action },
        });
        setStatusMessage(
          action === 'STRIKE'
            ? `Striked ${activeFeedItem.companyName} — moved to Pitch Review.`
            : action === 'SEND_TO_ATS'
              ? `Moved ${activeFeedItem.companyName} to Classic ATS queue.`
              : `Passed on ${activeFeedItem.companyName}.`,
        );
        const next = feedItems.filter((i) => i.id !== activeFeedItem.id);
        setFeedItems(next);
        setFeedIdx((i) => Math.min(i, Math.max(0, next.length - 1)));
      } catch {
        setStatusMessage('Triage action failed.');
      }
    },
    [activeFeedItem, feedItems],
  );

  // Keyboard-first triage: J/K or Left/Right to navigate, S (Strike), A (Send to Classic ATS), X (Pass)
  useEffect(() => {
    if (tab !== 'feed') return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      if (e.key === 'j' || e.key === 'J' || e.key === 'ArrowRight') {
        setFeedIdx((i) => Math.min(feedItems.length - 1, i + 1));
      } else if (e.key === 'k' || e.key === 'K' || e.key === 'ArrowLeft') {
        setFeedIdx((i) => Math.max(0, i - 1));
      } else if (e.key === 's' || e.key === 'S') {
        void handleTriage('STRIKE');
      } else if (e.key === 'a' || e.key === 'A') {
        void handleTriage('SEND_TO_ATS');
      } else if (e.key === 'x' || e.key === 'X') {
        void handleTriage('PASS');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tab, feedItems.length, handleTriage]);

  const activeReviewItem = useMemo(
    () => reviewItems.find((i) => i.id === selectedReviewId) ?? reviewItems[0] ?? null,
    [reviewItems, selectedReviewId],
  );

  const wordCount = countWords(draftBody);
  const bannedHits = useMemo(() => {
    const lower = draftBody.toLowerCase();
    return (profile?.bannedWords ?? []).filter(
      (w) => w.trim() && new RegExp(`\\b${w.trim().toLowerCase()}\\b`, 'i').test(lower),
    );
  }, [draftBody, profile?.bannedWords]);
  const slopPassed = wordCount <= 110 && bannedHits.length === 0;

  return (
    <div className="space-y-8 max-w-5xl mx-auto">
      <header className="space-y-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-foreground m-0">Direct Strike</h1>
          <p className="text-sm text-muted-foreground mt-1 mb-0">
            48-hour anti-job-board outreach directly to founders and hiring managers.
          </p>
        </div>

        {/* 5-Tab Stepper */}
        <nav aria-label="Direct Strike Steps" className="flex flex-wrap gap-2 border-b border-border pb-3">
          {STEPS.map((s) => (
            <Link
              key={s.id}
              href={s.href}
              className={cn(
                'px-4 py-2 rounded-lg text-sm font-medium transition-colors border',
                tab === s.id
                  ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                  : 'bg-card text-foreground border-border hover:bg-muted',
              )}
            >
              {s.label}
            </Link>
          ))}
        </nav>
      </header>

      {statusMessage && (
        <div className="rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm text-foreground">
          {statusMessage}
        </div>
      )}

      {/* STEP 1: SETUP */}
      {tab === 'setup' && (
        <section className="rounded-xl border border-border bg-card p-6 space-y-6">
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div>
              <h2 className="text-lg font-semibold m-0">Voice &amp; Sending Configuration</h2>
              <p className="text-xs text-muted-foreground mt-1 mb-0">
                Gmail / IMAP:{' '}
                {imapConnected ? `Connected (${imapUsername ?? 'active'})` : 'Not connected (local drafts only)'}
              </p>
            </div>
            <Badge variant={imapConnected ? 'secondary' : 'outline'}>
              {imapConnected ? 'IMAP Connected' : 'Local Mode'}
            </Badge>
          </div>

          <div className="space-y-2">
            <label htmlFor="voice-samples" className="text-sm font-medium text-foreground block">
              Voice Samples (separate samples with ---)
            </label>
            <Textarea
              id="voice-samples"
              rows={5}
              value={voiceSamplesText}
              onChange={(e) => setVoiceSamplesText(e.target.value)}
              placeholder="Paste 2-3 real emails you wrote..."
            />
          </div>

          <div className="space-y-2">
            <label htmlFor="banned-words" className="text-sm font-medium text-foreground block">
              Never-Use Words (comma-separated)
            </label>
            <Input
              id="banned-words"
              value={bannedWordsText}
              onChange={(e) => setBannedWordsText(e.target.value)}
              placeholder="synergy, passionate, thrilled, delve"
            />
          </div>

          <div className="space-y-2">
            <span className="text-sm font-medium text-foreground block">Send Mode</span>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {(
                [
                  {
                    id: 'approve_each',
                    label: 'Approve Each (Default)',
                    desc: 'Every email waits for your 1-click sign-off.',
                  },
                  { id: 'hybrid', label: 'Hybrid', desc: 'Auto-sends verified ≥88; queues the rest.' },
                  { id: 'autopilot', label: 'Full Autopilot', desc: 'Up to 10/weekday to verified addresses.' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setSendMode(m.id)}
                  className={cn(
                    'text-left p-3.5 rounded-lg border transition-colors',
                    sendMode === m.id ? 'border-primary bg-primary/5' : 'border-border bg-background hover:bg-muted/40',
                  )}
                >
                  <div className="font-semibold text-sm text-foreground">{m.label}</div>
                  <div className="text-xs text-muted-foreground mt-1">{m.desc}</div>
                </button>
              ))}
            </div>
          </div>

          <div className="flex justify-end">
            <Button
              type="button"
              onClick={async () => {
                await api('/api/direct/profile', {
                  method: 'PUT',
                  body: {
                    voiceSamples: voiceSamplesText
                      .split('---')
                      .map((s) => s.trim())
                      .filter(Boolean),
                    bannedWords: bannedWordsText
                      .split(',')
                      .map((w) => w.trim())
                      .filter(Boolean),
                    sendMode,
                  },
                });
                setStatusMessage('Saved Direct Strike setup.');
              }}
            >
              Save Setup
            </Button>
          </div>
        </section>
      )}

      {/* STEP 2: 48H FEED */}
      {tab === 'feed' && (
        <section className="space-y-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{feedItems.length > 0 ? `Card ${feedIdx + 1} of ${feedItems.length}` : '0 active cards'}</span>
            <span className="font-mono">Shortcuts: J/K (Nav) · S (Strike) · A (Classic ATS) · X (Pass)</span>
          </div>

          {!activeFeedItem ? (
            <div className="rounded-xl border border-border bg-card p-10 text-center space-y-2">
              <h2 className="text-lg font-semibold m-0">48-Hour Feed is clear</h2>
              <p className="text-sm text-muted-foreground m-0">
                Run `career-strike signals` or sync boards in Classic Workspace to populate fresh signals.
              </p>
            </div>
          ) : (
            <div className="rounded-xl border border-border bg-card p-8 shadow-xs space-y-6">
              <div className="flex items-start justify-between gap-4 flex-wrap">
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <Badge variant="secondary" className="uppercase text-[11px]">
                      {activeFeedItem.signalSource}
                    </Badge>
                    <Badge variant="outline" className="font-mono text-[11px]">
                      {formatCountdown(activeFeedItem.expiresAt)}
                    </Badge>
                    <Badge variant="outline" className="font-mono text-[11px]">
                      Match {activeFeedItem.matchScore}
                    </Badge>
                  </div>
                  <h2 className="text-2xl font-bold text-foreground m-0">{activeFeedItem.targetRole}</h2>
                  <p className="text-base text-muted-foreground m-0">{activeFeedItem.companyName}</p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-border">
                <Button type="button" size="lg" onClick={() => void handleTriage('STRIKE')}>
                  Strike (S)
                </Button>
                <Button type="button" size="lg" variant="secondary" onClick={() => void handleTriage('SEND_TO_ATS')}>
                  Move to Classic ATS (A)
                </Button>
                <Button type="button" size="lg" variant="outline" onClick={() => void handleTriage('PASS')}>
                  Pass (X)
                </Button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* STEP 3: PITCH REVIEW */}
      {tab === 'review' && (
        <section className="space-y-4">
          {!activeReviewItem ? (
            <div className="rounded-xl border border-border bg-card p-10 text-center space-y-2">
              <h2 className="text-lg font-semibold m-0">No Striked drafts waiting for review</h2>
              <p className="text-sm text-muted-foreground m-0">
                Strike an item from the 48h Feed or click &ldquo;Direct Strike this Role&rdquo; on a job.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              {/* Left: Decision-maker + Microsite + Resume PDF */}
              <div className="rounded-xl border border-border bg-card p-6 space-y-4">
                <h2 className="text-lg font-semibold m-0">Decision-Maker &amp; Assets</h2>
                <div className="p-4 rounded-lg border border-border bg-muted/30 space-y-1.5 text-sm">
                  <div className="font-semibold text-foreground">
                    {activeReviewItem.recipientName ?? 'Hiring Manager'}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {activeReviewItem.recipientRole ?? activeReviewItem.targetRole}
                  </div>
                  <div className="pt-2">
                    <label htmlFor="recipient-email" className="text-xs font-medium block mb-1">
                      Recipient Email
                    </label>
                    <Input
                      id="recipient-email"
                      value={recipientEmail}
                      onChange={(e) => setRecipientEmail(e.target.value)}
                      placeholder="founder@example.com"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  <Badge variant="secondary">Resume Studio 1-Page PDF Ready</Badge>
                  {activeReviewItem.pitchUrl && (
                    <Badge variant="outline" className="font-mono">
                      Microsite: {activeReviewItem.pitchUrl.split('/').slice(-2).join('/')}
                    </Badge>
                  )}
                </div>

                {reviewItems.length > 1 && (
                  <div className="space-y-1.5 pt-2 border-t border-border">
                    <span className="text-xs font-medium text-muted-foreground block">Other Striked Items</span>
                    <div className="flex flex-wrap gap-2">
                      {reviewItems.map((ri) => (
                        <Button
                          key={ri.id}
                          type="button"
                          size="sm"
                          variant={ri.id === activeReviewItem.id ? 'default' : 'outline'}
                          onClick={() => {
                            setSelectedReviewId(ri.id);
                            setDraftSubject(ri.draftSubject ?? '');
                            setDraftBody(ri.draftBody ?? '');
                            setRecipientEmail(ri.recipientEmail ?? '');
                          }}
                        >
                          {ri.companyName}
                        </Button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Right: Editable Draft + Live Word Count + Slop Badge */}
              <div className="rounded-xl border border-border bg-card p-6 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-lg font-semibold m-0">Plain-Text Pitch</h2>
                  <div className="flex items-center gap-2">
                    <Badge variant={wordCount <= 110 ? 'secondary' : 'destructive'} className="font-mono">
                      {wordCount} / 110 words
                    </Badge>
                    <Badge variant={slopPassed ? 'secondary' : 'destructive'}>
                      {slopPassed ? 'Slop Linter Pass' : 'Needs Trim'}
                    </Badge>
                  </div>
                </div>

                <div className="space-y-2">
                  <label htmlFor="draft-subject" className="text-xs font-medium block">
                    Subject
                  </label>
                  <Input id="draft-subject" value={draftSubject} onChange={(e) => setDraftSubject(e.target.value)} />
                </div>

                <div className="space-y-2">
                  <label htmlFor="draft-body" className="text-xs font-medium block">
                    Body
                  </label>
                  <Textarea id="draft-body" rows={8} value={draftBody} onChange={(e) => setDraftBody(e.target.value)} />
                </div>

                <div className="flex justify-end">
                  <Button
                    type="button"
                    size="lg"
                    disabled={!slopPassed}
                    onClick={async () => {
                      const res = await api<{ item: DirectQueueItem }>(
                        `/api/direct/review/${encodeURIComponent(activeReviewItem.id)}/approve`,
                        {
                          method: 'POST',
                          body: { draftSubject, draftBody, recipientEmail: recipientEmail || null },
                        },
                      );
                      setStatusMessage(`Approved & queued pitch for ${res.item.companyName}.`);
                      setReviewItems((prev) => prev.filter((i) => i.id !== activeReviewItem.id));
                    }}
                  >
                    Approve &amp; Queue
                  </Button>
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {/* STEP 4: OUTBOX & CADENCE */}
      {tab === 'outbox' && (
        <section className="rounded-xl border border-border bg-card p-6 space-y-5">
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div>
              <h2 className="text-lg font-semibold m-0">Outbox &amp; Day 3 / 5 / 7 Cadence</h2>
              <p className="text-xs text-muted-foreground mt-1 mb-0">
                Daily send progress: {sentToday} / {dailyCap} today
              </p>
            </div>
            <Button
              type="button"
              onClick={async () => {
                const res = await api<{ sentIds: string[]; remainingCap: number }>('/api/direct/outbox/dispatch', {
                  method: 'POST',
                });
                setStatusMessage(
                  `Dispatched ${res.sentIds.length} message(s). ${res.remainingCap} left in today's cap.`,
                );
                void loadAll();
              }}
            >
              Send Queued Batch
            </Button>
          </div>

          <div className="w-full h-2.5 bg-muted rounded-full overflow-hidden">
            <div
              className="h-full bg-primary transition-all"
              style={{ width: `${Math.min(100, Math.round((sentToday / Math.max(1, dailyCap)) * 100))}%` }}
            />
          </div>

          {outboxItems.length === 0 ? (
            <p className="text-sm text-muted-foreground italic m-0">No queued or sent threads yet.</p>
          ) : (
            <ul className="space-y-3 list-none p-0 m-0">
              {outboxItems.map((item) => (
                <li
                  key={item.id}
                  className="p-4 rounded-lg border border-border bg-background flex items-center justify-between gap-4 flex-wrap"
                >
                  <div>
                    <div className="font-semibold text-sm text-foreground">
                      {item.companyName} — {item.targetRole}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {item.recipientEmail ?? 'No email'} · Status: {item.outboxStatus} · Cadence Stage:{' '}
                      {item.followupStage}/3
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={async () => {
                        await api(`/api/direct/outbox/${encodeURIComponent(item.id)}/thread`, {
                          method: 'POST',
                          body: { action: item.outboxStatus === 'PAUSED' ? 'resume' : 'pause' },
                        });
                        void loadAll();
                      }}
                    >
                      {item.outboxStatus === 'PAUSED' ? 'Resume' : 'Pause'}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={async () => {
                        await api(`/api/direct/outbox/${encodeURIComponent(item.id)}/thread`, {
                          method: 'POST',
                          body: { action: 'cancel' },
                        });
                        void loadAll();
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* STEP 5: LIVE PULSE */}
      {tab === 'pulse' && (
        <section className="rounded-xl border border-border bg-card p-6 space-y-5">
          <h2 className="text-lg font-semibold m-0">Live Pulse &amp; Conversion Stats</h2>
          {stats && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div className="p-3 rounded-lg border border-border bg-muted/30">
                <div className="text-muted-foreground">Total Sent</div>
                <div className="text-xl font-bold font-mono">{stats.totalSent}</div>
              </div>
              <div className="p-3 rounded-lg border border-border bg-muted/30">
                <div className="text-muted-foreground">Open Rate</div>
                <div className="text-xl font-bold font-mono">{stats.openRate}%</div>
              </div>
              <div className="p-3 rounded-lg border border-border bg-muted/30">
                <div className="text-muted-foreground">Reply Rate</div>
                <div className="text-xl font-bold font-mono">{stats.replyRate}%</div>
              </div>
              <div className="p-3 rounded-lg border border-border bg-muted/30">
                <div className="text-muted-foreground">Daily Cap Used</div>
                <div className="text-xl font-bold font-mono">
                  {stats.sentToday}/{stats.dailyCap}
                </div>
              </div>
            </div>
          )}

          {pulseEvents.length === 0 ? (
            <p className="text-sm text-muted-foreground italic m-0">No pitch opens, sends, or replies yet.</p>
          ) : (
            <ul className="space-y-2 list-none p-0 m-0 text-sm">
              {pulseEvents.map((ev) => (
                <li
                  key={ev.id}
                  className="p-3 rounded-lg border border-border bg-background flex justify-between gap-4"
                >
                  <span>{ev.detail}</span>
                  <span className="font-mono text-xs text-muted-foreground">
                    {new Date(ev.timestamp).toLocaleString()}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

export default DirectStrike;
