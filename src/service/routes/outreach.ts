import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  computeOutreachStats,
  createOutreachCampaign,
  dispatchCampaigns,
  listOutreachCampaigns,
  recordMicrositeOpen,
} from '../../outreach/campaigns.js';
import { lintOutreachDraft } from '../../outreach/linter.js';
import {
  ContactInput,
  OutreachError,
  OutreachInput,
  type OutreachPurpose,
  type OutreachService,
} from '../../outreach/service.js';
import { buildColdOutreachDraft } from '../../outreach/templates.js';
import { listHiringSignals, runSignalsIngestor } from '../../signals/ingestor.js';
import type { Db } from '../../store/db.js';

const LintOutreachInput = z
  .object({
    subject: z.string().default(''),
    body: z.string().default(''),
    maxBodyWords: z.number().int().min(20).max(500).optional(),
    maxSubjectWords: z.number().int().min(1).max(20).optional(),
  })
  .strict();

const ColdTemplateInput = z
  .object({
    archetype: z.enum([
      'founder_direct',
      'hiring_manager',
      'recruiter_fast_track',
      'technical_peer',
      'value_teardown',
      'short_followup',
    ]),
    employer: z.string().trim().min(1).max(200),
    title: z.string().trim().min(1).max(200),
    candidateName: z.string().trim().min(1).max(120),
    contactName: z.string().trim().max(120).optional(),
    proofMetric: z.string().trim().min(1).max(400),
    proofUrl: z.string().trim().max(500).optional(),
    observation: z.string().trim().max(300).optional(),
  })
  .strict();

const EditInput = OutreachInput.partial().omit({ contactId: true }).strict();
const MarkSent = z.object({ confirmed: z.literal(true) }).strict();

function actorOf(req: FastifyRequest): string {
  return req.principal?.kind === 'dashboard' ? 'dashboard' : 'local-client';
}

function fail(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof OutreachError) return reply.code(409).send({ error: 'OUTREACH_STATE', message: err.message });
  if (err instanceof z.ZodError) return reply.code(400).send({ error: 'INVALID_INPUT', issues: err.issues });
  throw err;
}

export function registerOutreachRoutes(app: FastifyInstance, deps: { outreach: OutreachService; db?: Db }): void {
  const { outreach, db } = deps;

  app.get('/api/outreach', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    return { contacts: outreach.contacts(), drafts: outreach.list(), summary: outreach.summary() };
  });

  app.get<{ Querystring: { purpose?: string; contactId?: string } }>('/api/outreach/template', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    const purpose = (req.query.purpose ?? 'other') as OutreachPurpose;
    if (!['referral', 'recruiter', 'follow_up', 'thank_you', 'other'].includes(purpose)) {
      return reply.code(400).send({ error: 'UNKNOWN_PURPOSE' });
    }
    const contact = outreach.contacts().find((item) => item.id === req.query.contactId);
    if (!contact) return reply.code(404).send({ error: 'NOT_FOUND' });
    return {
      template: outreach.template(purpose, {
        contactName: contact.name,
        employer: contact.employer,
        roleTitle: contact.roleTitle,
      }),
    };
  });

  app.post('/api/outreach/contacts', async (req, reply) => {
    const parsed = ContactInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      return reply.code(201).send({ contact: outreach.addContact(parsed.data, actorOf(req)) });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.put<{ Params: { id: string } }>('/api/outreach/contacts/:id', async (req, reply) => {
    const parsed = ContactInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      return { contact: outreach.updateContact(req.params.id, parsed.data, actorOf(req)) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/outreach/contacts/:id', async (req, reply) => {
    if (!outreach.deleteContact(req.params.id, actorOf(req))) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { ok: true };
  });

  app.post('/api/outreach', async (req, reply) => {
    const parsed = OutreachInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      return reply.code(201).send({ draft: outreach.create(parsed.data, actorOf(req)) });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.put<{ Params: { id: string } }>('/api/outreach/:id', async (req, reply) => {
    const parsed = EditInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      return { draft: outreach.update(req.params.id, parsed.data, actorOf(req)) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/outreach/:id/request-approval', async (req, reply) => {
    try {
      return { draft: outreach.requestApproval(req.params.id, actorOf(req)) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/outreach/:id/approve', async (req, reply) => {
    if (req.principal?.kind !== 'dashboard') {
      return reply.code(403).send({
        error: 'APPROVAL_REQUIRES_DASHBOARD',
        message: 'Outreach messages can only be approved in the Career Strike dashboard.',
      });
    }
    try {
      return { draft: outreach.approve(req.params.id, 'dashboard') };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/outreach/:id/revoke', async (req, reply) => {
    try {
      return { draft: outreach.revokeApproval(req.params.id, actorOf(req)) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/outreach/:id/mark-sent', async (req, reply) => {
    if (req.principal?.kind !== 'dashboard') {
      return reply.code(403).send({ error: 'REQUIRES_DASHBOARD' });
    }
    const parsed = MarkSent.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'CONFIRMATION_REQUIRED',
        message: 'Confirm that you sent this message yourself. Career Strike never sends it for you.',
      });
    }
    try {
      return { draft: outreach.markSent(req.params.id, true, 'dashboard') };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/outreach/:id/dismiss', async (req, reply) => {
    try {
      return { draft: outreach.dismiss(req.params.id, actorOf(req)) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/outreach/:id/restore', async (req, reply) => {
    try {
      return { draft: outreach.restore(req.params.id, actorOf(req)) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/outreach/lint', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    const parsed = LintOutreachInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    return {
      lint: lintOutreachDraft(parsed.data.subject, parsed.data.body, {
        maxBodyWords: parsed.data.maxBodyWords,
        maxSubjectWords: parsed.data.maxSubjectWords,
      }),
    };
  });

  app.post('/api/outreach/cold-template', async (req, reply) => {
    if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
    const parsed = ColdTemplateInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const template = buildColdOutreachDraft(parsed.data);
    return { template, lint: lintOutreachDraft(template.subject, template.body) };
  });

  if (db) {
    app.get('/api/signals', async (req) => {
      const includeArchived = (req.query as { includeArchived?: string }).includeArchived === 'true';
      return { signals: listHiringSignals(db, { includeArchived }) };
    });

    app.post('/api/signals/ingest', async (req, reply) => {
      if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
      const body = (req.body ?? {}) as { fetchRemote?: boolean };
      const result = await runSignalsIngestor(db, { fetchRemote: Boolean(body.fetchRemote) });
      return result;
    });

    app.get('/api/outreach/campaigns', async () => {
      return { campaigns: listOutreachCampaigns(db) };
    });

    app.post('/api/outreach/campaigns', async (req, reply) => {
      if (req.principal?.kind === 'mcp-client') return reply.code(403).send({ error: 'FORBIDDEN' });
      const schema = z.object({
        signalId: z.string().nullable().optional(),
        signalSource: z.enum(['funding', 'hn_hiring', 'yc_waas', 'ats']).optional(),
        templateType: z.string().optional(),
        companyName: z.string().min(1),
        companyDomain: z.string().nullable().optional(),
        targetRole: z.string().min(1),
        signalSummary: z.string().optional(),
        score: z.number().min(0).max(100).optional(),
        contactName: z.string().nullable().optional(),
        contactTitle: z.string().nullable().optional(),
        contactEmail: z.string().nullable().optional(),
        emailVerified: z.boolean().optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
      const campaign = createOutreachCampaign(db, parsed.data);
      return reply.code(201).send({ campaign });
    });

    app.post('/api/outreach/campaigns/dispatch', async (_req, reply) => {
      return reply.send(dispatchCampaigns(db));
    });

    app.post('/api/outreach/microsite-ping', async (req, reply) => {
      const query = req.query as { campaignId?: string };
      const body = (req.body ?? {}) as { campaignId?: string };
      const campaignId = body.campaignId ?? query.campaignId;
      if (!campaignId) return reply.code(400).send({ error: 'MISSING_CAMPAIGN_ID' });
      const recorded = recordMicrositeOpen(db, campaignId);
      return { ok: recorded };
    });

    app.get('/api/outreach/microsite-ping', async (req, reply) => {
      const query = req.query as { campaignId?: string };
      if (!query.campaignId) return reply.code(400).send({ error: 'MISSING_CAMPAIGN_ID' });
      const recorded = recordMicrositeOpen(db, query.campaignId);
      return { ok: recorded };
    });

    app.get('/api/outreach/stats', async () => {
      return { stats: computeOutreachStats(db) };
    });
  }
}
