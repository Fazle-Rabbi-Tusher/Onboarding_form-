// The declarative form format, shared by the browser and the API.
//
// A form is data only: sections, fields and a closed set of conditions. The browser uses
// these checks for early feedback; the API runs exactly the same checks again before a
// request is saved, so the browser is never trusted.

export type FieldType =
  | 'text' | 'textarea' | 'email' | 'phone' | 'date' | 'select' | 'multiselect' | 'checkbox'
  | 'number' | 'licences' | 'access' | 'list' | 'info';

/** The answer to a `list` field when the person marks it as not applicable. */
export const NOT_APPLICABLE = 'not_applicable';
/** Most entries one `list` answer can hold, and the longest entry. */
export const LIST_MAX_ITEMS = 50;
export const LIST_MAX_ITEM_LENGTH = 160;

export type Condition =
  | { field: string; equals: string | boolean | number }
  | { field: string; notEquals: string | boolean | number }
  | { field: string; in: string[] };

export interface FieldOption {
  value: string;
  label: string;
}

/**
 * What choosing a licence in this field does to the company's count:
 * take one seat (`take`), give one back (`release`), or nothing (`none`, for example a
 * purchase request, where IC Technology updates the total once the licence is bought).
 */
export type LicenceEffect = 'take' | 'release' | 'none';

export interface FormField {
  id: string;
  type: FieldType;
  label: string;
  help?: string;
  required?: boolean;
  requiredWhen?: Condition;
  visibleWhen?: Condition;
  maxLength?: number;
  options?: FieldOption[];
  min?: number;
  max?: number;
  /** For `licences` fields. */
  effect?: LicenceEffect;
  /** For `licences` fields: allow more than one of a product (purchase requests). */
  maxQuantity?: number;
  /** For `list` fields: offer a "Not applicable" answer, which also satisfies `required`. */
  notApplicable?: boolean;
  /** For `list` fields: hint shown inside the empty entry box. */
  placeholder?: string;
}

export interface FormSection {
  id: string;
  title: string;
  help?: string;
  fields: FormField[];
}

export interface FormSchema {
  kind: RequestKind;
  title: string;
  /** One line under the title on the dashboard and in the side rail. */
  summary: string;
  intro?: string;
  sections: FormSection[];
}

export type RequestKind = 'onboard' | 'offboard' | 'change' | 'purchase';

export interface LicenceLine {
  licenceId: string;
  quantity: number;
}

export interface AccessLine {
  action: 'add' | 'remove';
  resourceType: string;
  label: string;
}

export type Answers = Record<string, unknown>;

export interface FieldIssue {
  field: string;
  code: string;
}

export function answerPresent(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

export function evaluate(condition: Condition | undefined, answers: Answers): boolean {
  if (!condition) return false;
  const value = answers[condition.field];
  if ('equals' in condition || 'notEquals' in condition) {
    const expected = 'equals' in condition ? condition.equals : condition.notEquals;
    let actual: unknown = value;
    // An unanswered checkbox is false; any other unanswered field equals nothing.
    if (actual === null || actual === undefined) actual = typeof expected === 'boolean' ? false : undefined;
    const same = actual === expected;
    return 'equals' in condition ? same : !same;
  }
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.some((item) => typeof item === 'string' && condition.in.includes(item));
  return typeof value === 'string' && condition.in.includes(value);
}

export interface FieldState {
  section: FormSection;
  field: FormField;
  visible: boolean;
  required: boolean;
}

function normalise(field: FormField, value: unknown): unknown {
  if (field.type === 'list' && Array.isArray(value)) {
    // Entries are trimmed, blanks dropped and repeats (ignoring case) kept once.
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (const item of value) {
      if (typeof item !== 'string') {
        out.push(item);
        continue;
      }
      const text = item.replace(/\s+/g, ' ').trim();
      if (!text || seen.has(text.toLowerCase())) continue;
      seen.add(text.toLowerCase());
      out.push(text);
    }
    return out;
  }
  if (typeof value === 'string') {
    const text = field.type === 'textarea' ? value.replace(/\r\n/g, '\n').trim() : value.trim();
    return field.type === 'email' ? text.toLowerCase() : text;
  }
  return value;
}

/**
 * Walks the form in order: a condition sees only the cleaned answers of earlier visible
 * fields. Returns each field's visibility and the answers that would be sent (hidden, blank
 * and unknown answers are left out).
 */
export function walk(schema: FormSchema, answers: Answers): { states: FieldState[]; clean: Answers } {
  const clean: Answers = {};
  const states: FieldState[] = [];
  for (const section of schema.sections) {
    for (const field of section.fields) {
      const visible = !field.visibleWhen || evaluate(field.visibleWhen, clean);
      if (field.type === 'info') {
        states.push({ section, field, visible, required: false });
        continue;
      }
      const required = visible && (field.required === true || (field.requiredWhen !== undefined && evaluate(field.requiredWhen, clean)));
      states.push({ section, field, visible, required });
      if (!visible) continue;
      const value = normalise(field, answers[field.id]);
      if (answerPresent(value)) clean[field.id] = value;
    }
  }
  return { states, clean };
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@.]{2,24}$/;
const PHONE = /^\+?[0-9 ()-]{6,24}$/;
const DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A real calendar day: Date.parse alone rolls 2027-02-30 over into March. */
export function isCalendarDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function checkValue(field: FormField, value: unknown): string | null {
  switch (field.type) {
    case 'text':
    case 'textarea': {
      if (typeof value !== 'string') return 'type';
      const limit = field.type === 'text' ? Math.min(field.maxLength ?? 200, 500) : Math.min(field.maxLength ?? 2000, 4000);
      return value.length > limit ? 'too_long' : null;
    }
    case 'email': return typeof value === 'string' && EMAIL.test(value) ? null : 'email';
    case 'phone': return typeof value === 'string' && PHONE.test(value) ? null : 'phone';
    case 'date': return typeof value === 'string' && isCalendarDate(value) ? null : 'date';
    case 'select': return typeof value === 'string' && (field.options ?? []).some((o) => o.value === value) ? null : 'option';
    case 'multiselect':
      return Array.isArray(value) && value.length <= 50 && value.every((item) => (field.options ?? []).some((o) => o.value === item)) ? null : 'option';
    case 'checkbox': return typeof value === 'boolean' ? null : 'type';
    case 'number': {
      if (typeof value !== 'number' || !Number.isInteger(value)) return 'number';
      return value < (field.min ?? 0) || value > (field.max ?? 1_000_000) ? 'range' : null;
    }
    case 'licences': {
      if (!Array.isArray(value) || value.length > 50) return 'type';
      const limit = Math.min(field.maxQuantity ?? 1, 500);
      const seen = new Set<string>();
      for (const line of value as LicenceLine[]) {
        if (typeof line !== 'object' || line === null || typeof line.licenceId !== 'string' || !ID.test(line.licenceId)) return 'type';
        if (seen.has(line.licenceId)) return 'type';
        seen.add(line.licenceId);
        if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > limit) return 'quantity';
      }
      return null;
    }
    case 'list': {
      if (value === NOT_APPLICABLE) return field.notApplicable ? null : 'type';
      if (!Array.isArray(value)) return 'type';
      if (value.length > LIST_MAX_ITEMS) return 'too_many';
      for (const item of value) {
        if (typeof item !== 'string') return 'type';
        if (item.length > LIST_MAX_ITEM_LENGTH) return 'too_long';
      }
      return null;
    }
    case 'access': {
      if (!Array.isArray(value) || value.length > 40) return 'type';
      const seen = new Set<string>();
      for (const line of value as AccessLine[]) {
        if (typeof line !== 'object' || line === null) return 'type';
        if (line.action !== 'add' && line.action !== 'remove') return 'type';
        if (!(field.options ?? []).some((o) => o.value === line.resourceType)) return 'option';
        const label = typeof line.label === 'string' ? line.label.trim() : '';
        if (label.length < 1 || label.length > 160) return 'label';
        const key = `${line.resourceType}\u001f${label.toLowerCase()}`;
        if (seen.has(key)) return 'duplicate';
        seen.add(key);
      }
      return null;
    }
    default: return null;
  }
}

/** The same checks run in the browser (early feedback) and in the API (the real check). */
export function validate(schema: FormSchema, answers: Answers): { clean: Answers; issues: FieldIssue[] } {
  const { states, clean } = walk(schema, answers);
  const issues: FieldIssue[] = [];
  for (const state of states) {
    if (!state.visible || state.field.type === 'info') continue;
    const value = clean[state.field.id];
    if (!answerPresent(value)) {
      if (state.required) issues.push({ field: state.field.id, code: 'required' });
      continue;
    }
    const problem = checkValue(state.field, value);
    if (problem) issues.push({ field: state.field.id, code: problem });
  }
  return { clean, issues };
}

export function fieldLabel(schema: FormSchema, fieldId: string): string {
  for (const section of schema.sections) {
    const field = section.fields.find((item) => item.id === fieldId);
    if (field) return field.label;
  }
  return fieldId;
}

/** Seat changes a set of clean answers asks for: +1 per seat taken, -1 per seat released. */
export function licenceChanges(schema: FormSchema, clean: Answers): Map<string, number> {
  const changes = new Map<string, number>();
  for (const section of schema.sections) {
    for (const field of section.fields) {
      if (field.type !== 'licences' || !field.effect || field.effect === 'none') continue;
      const lines = clean[field.id];
      if (!Array.isArray(lines)) continue;
      for (const line of lines as LicenceLine[]) {
        const delta = field.effect === 'take' ? line.quantity : -line.quantity;
        changes.set(line.licenceId, (changes.get(line.licenceId) ?? 0) + delta);
      }
    }
  }
  for (const [id, delta] of changes) if (delta === 0) changes.delete(id);
  return changes;
}

/** An answer as plain text, for the review screen, the request page and the helpdesk email. */
export function answerText(field: FormField, value: unknown, licenceName: (id: string) => string): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (field.type === 'select') return field.options?.find((option) => option.value === value)?.label ?? String(value);
  if (field.type === 'multiselect' && Array.isArray(value)) {
    return value.map((item) => field.options?.find((option) => option.value === item)?.label ?? String(item)).join(', ');
  }
  if (field.type === 'licences' && Array.isArray(value)) {
    return (value as LicenceLine[]).map((line) => `${licenceName(line.licenceId)}${line.quantity > 1 ? ` × ${line.quantity}` : ''}`).join(', ') || '—';
  }
  if (field.type === 'list') {
    if (value === NOT_APPLICABLE) return 'Not applicable';
    if (Array.isArray(value)) return value.map(String).join('\n') || '—';
  }
  if (field.type === 'access' && Array.isArray(value)) {
    return (value as AccessLine[])
      .map((line) => `${line.action === 'add' ? 'Add' : 'Remove'} ${field.options?.find((option) => option.value === line.resourceType)?.label ?? line.resourceType}: ${line.label}`)
      .join('\n') || '—';
  }
  if (field.type === 'date' && typeof value === 'string') {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    return match ? `${match[3]}/${match[2]}/${match[1]}` : value;
  }
  return typeof value === 'object' ? '—' : String(value);
}
