// How a request gets done: the company's steps (or the defaults), with the person's details
// filled in, plus a step for each backup that covers them. Used by the API when a request is
// raised, and by the staff screens to show the defaults.
import type { Answers, RequestKind } from './forms.ts';

export type ChecklistKind = 'onboard' | 'offboard';
export const CHECKLIST_KINDS: ChecklistKind[] = ['onboard', 'offboard'];

export function hasChecklist(kind: RequestKind): kind is ChecklistKind {
  return kind === 'onboard' || kind === 'offboard';
}

export const BACKUP_COVERS = [
  { value: 'mailbox', label: 'Mailbox' },
  { value: 'onedrive', label: 'OneDrive' },
  { value: 'sharepoint', label: 'SharePoint' },
  { value: 'teams', label: 'Teams' },
  { value: 'endpoint', label: 'Computer (endpoint)' },
] as const;
export type BackupCover = (typeof BACKUP_COVERS)[number]['value'];

export const MAX_STEPS = 60;
export const MAX_STEP_LENGTH = 500;

/** Words in curly brackets that a step can use; each is replaced with the request's answer. */
export const PLACEHOLDERS: Record<string, string> = {
  '{name}': 'Person’s name',
  '{email}': 'Their work email (leavers) or requested email (new starters)',
  '{date}': 'Start date or last working day',
  '{manager}': 'Reporting manager (new starters)',
  '{requestedBy}': 'Who raised the request',
};

export const DEFAULT_STEPS: Record<ChecklistKind, string[]> = {
  onboard: [
    'Check the request with {requestedBy} if anything is unclear',
    'Create the account for {name} ({email}) using the company naming standard',
    'Assign the licences in the request and set usage location',
    'Add to the email groups, shared mailboxes and SharePoint / Teams sites in the request',
    'Register MFA and set a temporary password; send it to {manager} by a separate channel',
    'Prepare the computer and enrol it in Intune',
    'Have everything ready before {date}, then reply to the ticket',
  ],
  offboard: [
    'Confirm the cutoff time with {requestedBy}',
    'Block sign-in for {email} and sign out all sessions',
    'Reset the password and remove MFA methods',
    'Mailbox: follow the request (convert to shared, delegate, forward)',
    'Hand over OneDrive files as requested',
    'Remove from groups, distribution lists and Teams',
    'Remove licences once the mailbox and files are handled',
    'Wipe or retire their devices in Intune and arrange equipment return',
    'Update the company documentation and reply to the ticket',
  ],
};

export interface CompanyBackup {
  productId: string;
  productName: string;
  covers: BackupCover[];
  allUsers: boolean;
  notes: string;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** The person a request is about: their name and work email, as given in the answers. */
export function personOf(kind: RequestKind, answers: Answers): { name: string; email: string } {
  if (kind === 'onboard') {
    return { name: `${text(answers.firstName)} ${text(answers.lastName)}`.trim(), email: text(answers.requestedEmail).toLowerCase() };
  }
  if (kind === 'offboard' || kind === 'change') return { name: text(answers.employeeName), email: text(answers.employeeEmail).toLowerCase() };
  return { name: '', email: '' };
}

export function fillStep(step: string, kind: ChecklistKind, answers: Answers, requestedBy: string): string {
  const person = personOf(kind, answers);
  const values: Record<string, string> = {
    '{name}': person.name || 'the person',
    '{email}': person.email || (kind === 'onboard' ? 'the standard address' : 'their account'),
    '{date}': text(kind === 'onboard' ? answers.startDate : answers.lastWorkingDay) || 'the date given',
    '{manager}': text(answers.manager) || text(answers.managerEmail) || 'their manager',
    '{requestedBy}': requestedBy,
  };
  return step.replace(/\{(name|email|date|manager|requestedBy)\}/g, (match) => values[match] ?? match).slice(0, MAX_STEP_LENGTH);
}

const coversText = (covers: readonly string[]): string => {
  const labels = BACKUP_COVERS.filter((item) => covers.includes(item.value)).map((item) => item.label.toLowerCase());
  return labels.length > 0 ? ` (${labels.join(', ')})` : '';
};

/**
 * The steps for one request: the company's own (or the defaults), then one for each backup
 * product. A leaver gets a step for each backup that covers them; a new starter gets one for
 * each backup that covers everyone, and a question for each that covers only some people.
 */
export function planSteps(input: {
  kind: ChecklistKind;
  answers: Answers;
  requestedBy: string;
  steps: string[] | null;
  backups: CompanyBackup[];
  /** Products staff have marked as covering this person. */
  personBackups: string[];
}): string[] {
  const { kind, answers, requestedBy } = input;
  const person = personOf(kind, answers);
  const who = person.name || 'this person';
  const out = (input.steps ?? DEFAULT_STEPS[kind]).map((step) => fillStep(step, kind, answers, requestedBy));
  for (const backup of input.backups) {
    const how = backup.notes.trim() ? `: ${backup.notes.trim()}` : '';
    if (kind === 'offboard') {
      if (backup.allUsers || input.personBackups.includes(backup.productId)) {
        out.push(`Backup — ${backup.productName}${coversText(backup.covers)} covers ${who}. Keep their data until the retention ends, then release the seat${how}`);
      }
    } else if (backup.allUsers) {
      out.push(`Backup — add ${who} to ${backup.productName}${coversText(backup.covers)}${how}`);
    } else {
      out.push(`Backup — ask whether ${who} needs ${backup.productName}${coversText(backup.covers)}; only some people are covered${how}`);
    }
  }
  return out.map((step) => step.slice(0, MAX_STEP_LENGTH)).slice(0, MAX_STEPS + 10);
}

/** A person as seen in Microsoft 365, read through CIPP (or the local sample stand-in). */
export interface PersonLookup {
  found: boolean;
  displayName: string | null;
  userPrincipalName: string | null;
  accountEnabled: boolean | null;
  jobTitle: string | null;
  department: string | null;
  createdAt: string | null;
  lastSignIn: string | null;
  manager: { name: string; email: string | null } | null;
  licences: string[];
  groups: Array<{ name: string; kind: string }>;
  devices: Array<{ name: string; os: string; compliance: string; lastSync: string | null; serial: string | null }>;
  oneDriveUsedBytes: number | null;
  /** Parts that could not be read, for example "devices". */
  missing: string[];
}
