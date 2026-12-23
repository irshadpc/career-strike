import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ApplicationService } from '../../applications/service.js';
import {
  approveAndQueueDirectItem,
  dispatchDirectOutbox,
  getDirectProfile,
  getDirectPulseAndStats,
  handoffJobToDirectStrike,
  listDirectByTriage,
  listDirectFeed,
  listDirectOutbox,
  triageDirectItem,
  updateDirectProfile,
  updateDirectThreadStatus,
} from '../../direct/service.js';
import type { Db } from '../../store/db.js';

export function registerDirectRoutes(app: FastifyInstance, deps: { db: Db; applications?: ApplicationService }): void {
  const { db, applications } = deps;

  app.get('/api/direct/profile', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    const profile = getDirectProfile(db);
    const imap = db.prepare('SELECT enabled, username, host, last_sync_at FROM imap_settings WHERE id = 1').get() as
      | { enabled: number; username: string | null; host: string | null; last_sync_at: string | null }
      | undefined;
    return {
      profile,
      imapConnected: Boolean(imap?.enabled),
      imapUsername: imap?.username ?? null,
    };
  });

  app.put('/api/direct/profile', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    const schema = z.object({
      voiceSamples: z.array(z.string()).optional(),
      bannedWords: z.array(z.string()).optional(),
      sendMode: z.enum(['approve_each', 'hybrid', 'autopilot']).optional(),
      dailyCap: z.number().int().min(1).max(50).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    return { profile: updateDirectProfile(db, parsed.data) };
  });

  app.get('/api/direct/feed', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    return { items: listDirectFeed(db) };
  });

  app.post<{ Params: { id: string } }>('/api/direct/feed/:id/triage', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    const schema = z.object({ action: z.enum(['STRIKE', 'SEND_TO_ATS', 'PASS']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT' });
    const item = await triageDirectItem(db, req.params.id, parsed.data.action, { applications });
    if (!item) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { item };
  });

  app.post<{ Params: { jobId: string } }>('/api/direct/handoff/:jobId', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    const body = (req.body ?? {}) as { matchScore?: number };
    const item = handoffJobToDirectStrike(db, req.params.jobId, { matchScore: body.matchScore });
    if (!item) return reply.code(404).send({ error: 'JOB_NOT_FOUND' });
    return { item };
  });

  app.get('/api/direct/review', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    const items = listDirectByTriage(db, 'STRIKED').filter((i) => i.outboxStatus === 'DRAFT');
    return { items };
  });

  app.post<{ Params: { id: string } }>('/api/direct/review/:id/approve', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    const schema = z.object({
      draftSubject: z.string().optional(),
      draftBody: z.string().optional(),
      recipientEmail: z.string().nullable().optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT' });
    const res = approveAndQueueDirectItem(db, req.params.id, parsed.data);
    if (!res.ok) return reply.code(422).send({ error: 'LINT_OR_VALIDATION_FAILED', message: res.error });
    return { item: res.item };
  });

  app.get('/api/direct/outbox', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    const items = listDirectOutbox(db);
    const { stats } = getDirectPulseAndStats(db);
    return { items, sentToday: stats.sentToday, dailyCap: stats.dailyCap };
  });

  app.post('/api/direct/outbox/dispatch', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    return dispatchDirectOutbox(db);
  });

  app.post<{ Params: { id: string } }>('/api/direct/outbox/:id/thread', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    const schema = z.object({ action: z.enum(['pause', 'resume', 'cancel']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT' });
    const item = updateDirectThreadStatus(db, req.params.id, parsed.data.action);
    if (!item) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { item };
  });

  app.get('/api/direct/pulse', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    return getDirectPulseAndStats(db);
  });
}
