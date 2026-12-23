import fs from 'node:fs';
import path from 'node:path';
import type { RecruiterProfileContext } from '../career/recruiter-scorer.js';

export interface MicrositeComparisonRow {
  whatYoureBuilding: string;
  whatIveShipped: string;
}

export interface GenerateMicrositeInput {
  campaignId: string;
  companyName: string;
  targetRole: string;
  signalSummary: string;
  signalSource: string;
  score: number;
  profile: RecruiterProfileContext;
  proofLinks?: string[];
  verifiedPdfPath?: string | null;
  webhookUrl?: string | null;
  baseDir?: string;
}

export interface GeneratedMicrosite {
  companySlug: string;
  filePath: string;
  html: string;
}

export function slugifyCompany(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'company'
  );
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Builds a truth-locked 3-point "What You're Building vs. What I've Shipped" grid from profile.json / Master Vault.
 */
export function buildTruthLockedComparisonGrid(
  input: Pick<GenerateMicrositeInput, 'companyName' | 'targetRole' | 'signalSummary' | 'profile'>,
): MicrositeComparisonRow[] {
  const verifiedBullets = (input.profile.experience ?? [])
    .filter((e) => e.verified !== false)
    .flatMap((e) =>
      (e.bullets ?? []).map((b) => ({
        bullet: b,
        role: e.role,
        company: e.company,
      })),
    );

  const prompts = [
    `Scaling ${input.targetRole} systems at ${input.companyName}`,
    `Shipping reliable product & platform velocity (${input.signalSummary.slice(0, 80)})`,
    'Production observability, performance, and measurable delivery',
  ];

  return prompts.map((need, idx) => {
    const match = verifiedBullets[idx];
    const shipped = match
      ? `${match.bullet} (${match.role} @ ${match.company})`
      : `${input.profile.skills?.slice(0, 4).join(', ') || 'Production engineering'} verified in attached 1-page resume.`;
    return {
      whatYoureBuilding: need,
      whatIveShipped: shipped,
    };
  });
}

export function shouldGenerateMicrosite(score: number, signalSource: string): boolean {
  return score >= 85 || signalSource === 'funding';
}

/**
 * Generates a lightweight static HTML pitch microsite under artifacts/sites/<company_slug>/index.html
 * with a minimal beacon ping to the configured webhook endpoint.
 */
export function generateMicrosite(input: GenerateMicrositeInput): GeneratedMicrosite {
  const companySlug = slugifyCompany(input.companyName);
  const rootDir = input.baseDir ?? path.join(process.cwd(), 'artifacts', 'sites');
  const siteDir = path.join(rootDir, companySlug);
  const filePath = path.join(siteDir, 'index.html');

  const rows = buildTruthLockedComparisonGrid(input);
  const proofLinks = [
    ...(input.proofLinks ?? []),
    input.profile.githubUrl,
    input.profile.linkedinUrl,
    input.profile.portfolioUrl,
  ].filter((u): u is string => Boolean(u));

  const beaconEndpoint =
    input.webhookUrl?.trim() || `/api/outreach/microsite-ping?campaignId=${encodeURIComponent(input.campaignId)}`;

  const candidateName = input.profile.fullName || 'Candidate';
  const pdfLink = input.verifiedPdfPath
    ? `<a class="btn" href="${escapeHtml(input.verifiedPdfPath)}">Download Verified 1-Page PDF</a>`
    : '';

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(candidateName)} × ${escapeHtml(input.companyName)} — ${escapeHtml(input.targetRole)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 780px; margin: 40px auto; padding: 0 20px; color: #18181b; line-height: 1.55; }
    h1 { font-size: 1.75rem; margin-bottom: 0.25rem; }
    .meta { color: #52525b; font-size: 0.95rem; margin-bottom: 1.5rem; }
    table { width: 100%; border-collapse: collapse; margin: 1.5rem 0; }
    th, td { border: 1px solid #e4e4e7; padding: 12px; text-align: left; vertical-align: top; font-size: 0.92rem; }
    th { background: #f4f4f5; font-weight: 600; }
    .links { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 1.25rem; }
    .btn { display: inline-block; padding: 8px 14px; border: 1px solid #18181b; border-radius: 6px; text-decoration: none; color: #18181b; font-size: 0.9rem; font-weight: 500; }
  </style>
</head>
<body>
  <h1>${escapeHtml(candidateName)} → ${escapeHtml(input.companyName)}</h1>
  <div class="meta">Target Role: <strong>${escapeHtml(input.targetRole)}</strong></div>
  <table>
    <thead>
      <tr>
        <th>What You're Building</th>
        <th>What I've Shipped (Verified)</th>
      </tr>
    </thead>
    <tbody>
      ${rows
        .map(
          (r) => `<tr>
        <td>${escapeHtml(r.whatYoureBuilding)}</td>
        <td>${escapeHtml(r.whatIveShipped)}</td>
      </tr>`,
        )
        .join('\n      ')}
    </tbody>
  </table>
  <div class="links">
    ${pdfLink}
    ${proofLinks.map((u) => `<a class="btn" href="${escapeHtml(u)}" target="_blank" rel="noopener noreferrer">${escapeHtml(u)}</a>`).join('\n    ')}
  </div>
  <script>
    (function () {
      var endpoint = ${JSON.stringify(beaconEndpoint)};
      var payload = JSON.stringify({ campaignId: ${JSON.stringify(input.campaignId)}, openedAt: new Date().toISOString() });
      if (navigator.sendBeacon) {
        navigator.sendBeacon(endpoint, new Blob([payload], { type: 'application/json' }));
      } else if (window.fetch) {
        fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload, keepalive: true }).catch(function () {});
      }
    })();
  </script>
</body>
</html>
`;

  fs.mkdirSync(siteDir, { recursive: true });
  fs.writeFileSync(filePath, html, 'utf8');

  return {
    companySlug,
    filePath,
    html,
  };
}
