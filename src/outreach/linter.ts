/**
 * Deterministic Anti-Slop & Conciseness Linter for Cold Outreach & Screening Answers.
 *
 * Enforces:
 *   - Subject line <= 6 words (natural, non-clickbait)
 *   - Body <= 110 words for cold outreach
 *   - Zero banned AI clichés ("delve", "thrilled", "passionate", "synergy", "excited to apply", "leverage", etc.)
 *   - Max 1 em-dash (—)
 *   - Concrete proof-of-work presence (number, %, $, latency, or URL)
 */

export interface OutreachLintOptions {
  maxBodyWords?: number;
  maxSubjectWords?: number;
  maxEmDashes?: number;
  requireProofOfWork?: boolean;
}

export interface OutreachLintResult {
  passed: boolean;
  subjectWordCount: number;
  bodyWordCount: number;
  emDashCount: number;
  hasProofOfWork: boolean;
  cliches: string[];
  errors: string[];
  warnings: string[];
}

const BANNED_OUTREACH_PHRASES: readonly [RegExp, string][] = [
  [/\bdelve\b/i, 'delve'],
  [/\bthrilled\b/i, 'thrilled'],
  [/\bpassionate\b/i, 'passionate'],
  [/\bsynerg(?:y|ies|istic)\b/i, 'synergy'],
  [/\bexcited to apply\b/i, 'excited to apply'],
  [/\bleverag(?:e|ed|ing)\b/i, 'leverage'],
  [/\btapestry\b/i, 'tapestry'],
  [/\bcutting[\s-]edge\b/i, 'cutting-edge'],
  [/\bgame[\s-]changer\b/i, 'game-changer'],
  [/\bhit the ground running\b/i, 'hit the ground running'],
  [/\bunique blend of\b/i, 'unique blend of'],
  [/\bi hope this (?:email|message|note) finds you well\b/i, 'I hope this finds you well'],
];

const PROOF_OF_WORK_RE =
  /(?:\b\d+(?:\.\d+)?%|\$\d+|\b\d+(?:\.\d+)?\s*(?:ms|s|x|k|m|users?|customers?|engineers?|req\/s|rps|qps)\b|https?:\/\/\S+)/i;

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function lintOutreachDraft(
  subject: string,
  body: string,
  options: OutreachLintOptions = {},
): OutreachLintResult {
  const maxBodyWords = options.maxBodyWords ?? 110;
  const maxSubjectWords = options.maxSubjectWords ?? 6;
  const maxEmDashes = options.maxEmDashes ?? 1;
  const requireProofOfWork = options.requireProofOfWork ?? true;

  const errors: string[] = [];
  const warnings: string[] = [];
  const cliches: string[] = [];

  const subjectWordCount = countWords(subject);
  const bodyWordCount = countWords(body);
  const combined = `${subject}\n${body}`;
  const emDashCount = (combined.match(/—/g) ?? []).length;
  const hasProofOfWork = PROOF_OF_WORK_RE.test(body);

  if (subjectWordCount === 0) {
    errors.push('Subject line cannot be empty.');
  } else if (subjectWordCount > maxSubjectWords) {
    errors.push(`Subject line is ${subjectWordCount} words (max ${maxSubjectWords}). Keep it short and natural.`);
  }

  if (bodyWordCount === 0) {
    errors.push('Message body cannot be empty.');
  } else if (bodyWordCount > maxBodyWords) {
    errors.push(`Body is ${bodyWordCount} words (max ${maxBodyWords}). Trim filler so busy readers finish it.`);
  }

  if (emDashCount > maxEmDashes) {
    errors.push(`Found ${emDashCount} em-dashes (max ${maxEmDashes}). Excessive em-dashes are a common AI tell.`);
  }

  for (const [pattern, label] of BANNED_OUTREACH_PHRASES) {
    if (pattern.test(combined)) {
      cliches.push(label);
    }
  }
  if (cliches.length > 0) {
    errors.push(`Remove AI clichés: ${cliches.join(', ')}.`);
  }

  if (requireProofOfWork && !hasProofOfWork) {
    warnings.push('Add at least one concrete metric (%, $, latency, scale) or proof-of-work URL to stand out.');
  }

  return {
    passed: errors.length === 0,
    subjectWordCount,
    bodyWordCount,
    emDashCount,
    hasProofOfWork,
    cliches,
    errors,
    warnings,
  };
}
