export interface CandidatePii {
  email?: string | null;
  phone?: string | null;
  address?: string | null;
}

const EMAIL_TOKEN = '{{EMAIL}}';
const PHONE_TOKEN = '{{PHONE}}';
const ADDRESS_TOKEN = '{{ADDRESS}}';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replaces raw candidate PII (email, phone, street address) with deterministic placeholders
 * before any text is sent to an external LLM or MCP client.
 */
export function redactPii(text: string, pii: CandidatePii): string {
  let out = text;
  if (pii.email?.trim()) {
    out = out.replace(new RegExp(escapeRegExp(pii.email.trim()), 'gi'), EMAIL_TOKEN);
  }
  if (pii.phone?.trim()) {
    const raw = pii.phone.trim();
    out = out.replace(new RegExp(escapeRegExp(raw), 'g'), PHONE_TOKEN);
    const digits = raw.replace(/\D/g, '');
    if (digits.length >= 7) {
      const flexibleDigits = digits.split('').map(escapeRegExp).join('[\\s().-]*');
      out = out.replace(new RegExp(flexibleDigits, 'g'), PHONE_TOKEN);
    }
  }
  if (pii.address?.trim()) {
    out = out.replace(new RegExp(escapeRegExp(pii.address.trim()), 'gi'), ADDRESS_TOKEN);
  }
  return out;
}

/**
 * Restores local PII placeholders back to the candidate's real contact details.
 */
export function rehydratePii(text: string, pii: CandidatePii): string {
  let out = text;
  if (pii.email?.trim()) {
    out = out.replaceAll(EMAIL_TOKEN, pii.email.trim());
  }
  if (pii.phone?.trim()) {
    out = out.replaceAll(PHONE_TOKEN, pii.phone.trim());
  }
  if (pii.address?.trim()) {
    out = out.replaceAll(ADDRESS_TOKEN, pii.address.trim());
  }
  return out;
}
