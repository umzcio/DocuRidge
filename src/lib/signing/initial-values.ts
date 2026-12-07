/**
 * The values a signing page starts its fields with, and so submits for any
 * the signer leaves as they are. Each is shown on the page as the text it
 * submits: a sender's default only where the page shows the field's value
 * as that text (fields/defaults.ts `fieldDefault`), and a DATE's only where
 * it is locked, since the server dates any other DATE itself; the
 * recipient's own name and email; and, on a field they may edit, their
 * account profile.
 *
 * Imports nothing at runtime beyond fields/defaults.ts: the signing page uses it.
 */
import { fieldDefault } from '../fields/defaults';

export interface PageField {
  id: string;
  type: string;
  defaultValue?: string | null;
  /** As the page reads it (fields/defaults.ts `fieldReadOnly`). */
  readOnly?: boolean;
}

export interface PageRecipient {
  name: string;
  email: string;
  jobTitle?: string | null;
  phone?: string | null;
  address?: string | null;
  company?: string | null;
}

export function initialFieldValues(fields: readonly PageField[], recipient: PageRecipient): Record<string, string> {
  const init: Record<string, string> = {};
  for (const f of fields) {
    const given = fieldDefault(f.type, f.defaultValue);
    if (given !== undefined && (f.type !== 'DATE' || f.readOnly)) init[f.id] = given;
    if (f.type === 'NAME') init[f.id] = recipient.name;
    if (f.type === 'EMAIL') init[f.id] = recipient.email;
    // A read-only field keeps the sender's text; the server refuses any other.
    if (f.readOnly) continue;
    if (f.type === 'JOB_TITLE' && recipient.jobTitle) init[f.id] = recipient.jobTitle;
    if (f.type === 'PHONE' && recipient.phone) init[f.id] = recipient.phone;
    if (f.type === 'ADDRESS' && recipient.address) init[f.id] = recipient.address;
    if (f.type === 'COMPANY' && recipient.company) init[f.id] = recipient.company;
  }
  return init;
}
