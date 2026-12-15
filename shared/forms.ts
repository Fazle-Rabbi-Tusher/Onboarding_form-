// The declarative form format, shared by the browser and the tests.
//
// A form is data only: sections, fields and a closed set of conditions. There are no
// scripts, markup or expressions. The database validates every submission against the
// published version; the checks here exist to give people early, friendly feedback and
// are never relied on for safety.

export type FieldType =
  | 'text' | 'textarea' | 'email' | 'phone' | 'date' | 'select' | 'multiselect' | 'checkbox'
  | 'number' | 'products' | 'employee' | 'access' | 'info';

export type Condition =
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition }
  | { field: string; equals: string | boolean | number }
  | { field: string; notEquals: string | boolean | number }
  | { field: string; in: string[] }
  | { field: string; answered: boolean };

export interface FieldOption {
  value: string;
  label: string;
}

export interface FieldTask {
  code: string;
  label: string;
  timing?: 'any' | 'at_effective';
  kind?: 'checklist' | 'handover';
  always?: boolean;
  perOption?: boolean;
  when?: Condition;
}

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
  binding?: string;
  min?: number;
  max?: number;
  maxQuantity?: number;
  task?: FieldTask;
  group?: 'removal';
}

export interface FormSection {
  id: string;
  title: string;
  help?: string;
  visibleWhen?: Condition;
  fields: FormField[];
}

export interface FormPreset {
  id: string;
  label: string;
  values: Record<string, unknown>;
}

export interface FormSchema {
  schemaVersion: 1;
  title?: string;
  intro?: string;
  sections: FormSection[];
  presets?: FormPreset[];
}

export interface ProductLine {
  productId: string;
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

/** Mirrors the database's condition evaluation exactly, including its treatment of blanks. */
export function evaluate(condition: Condition | undefined, answers: Answers, depth = 0): boolean {
  if (!condition || typeof condition !== 'object' || depth > 4) return false;
  if ('all' in condition) return condition.all.every((item) => evaluate(item, answers, depth + 1));
  if ('any' in condition) return condition.any.some((item) => evaluate(item, answers, depth + 1));
  if ('not' in condition) return !evaluate(condition.not, answers, depth + 1);
  const value = answers[condition.field];
  if ('answered' in condition) return answerPresent(value) === condition.answered;
  if ('equals' in condition || 'notEquals' in condition) {
    const expected = 'equals' in condition ? condition.equals : condition.notEquals;
    let actual: unknown = value;
    // An unanswered checkbox is false; any other unanswered field equals nothing.
    if (actual === null || actual === undefined) actual = typeof expected === 'boolean' ? false : undefined;
    const same = actual === expected;
    return 'equals' in condition ? same : !same;
  }
  if ('in' in condition) {
    if (value === null || value === undefined) return false;
    if (Array.isArray(value)) return value.some((item) => typeof item === 'string' && condition.in.includes(item));
    return typeof value === 'string' && condition.in.includes(value);
  }
  return false;
}

export interface FieldState {
  section: FormSection;
  field: FormField;
  visible: boolean;
  required: boolean;
}

function normalise(field: FormField, value: unknown): unknown {
  if (typeof value === 'string') {
    const text = field.type === 'textarea' ? value.replace(/\r\n/g, '\n').trim() : value.trim();
    return field.type === 'email' ? text.toLowerCase() : text;
  }
  return value;
}

/**
 * Walks the form in order, as the database does: a condition sees only the cleaned answers
 * of earlier visible fields. Returns each field's visibility and the answers that would be
 * sent (hidden and blank answers are left out).
 */
export function walk(schema: FormSchema, answers: Answers): { states: FieldState[]; clean: Answers } {
  const clean: Answers = {};
  const states: FieldState[] = [];
  for (const section of schema.sections) {
    const sectionVisible = !section.visibleWhen || evaluate(section.visibleWhen, clean);
    for (const field of section.fields) {
      if (field.type === 'info') {
        states.push({ section, field, visible: sectionVisible && (!field.visibleWhen || evaluate(field.visibleWhen, clean)), required: false });
        continue;
      }
      const visible = sectionVisible && (!field.visibleWhen || evaluate(field.visibleWhen, clean));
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

/**
 * A real calendar day, as the database's date cast requires. Date.parse alone rolls days
 * such as 2027-02-30 over into the next month, so the parsed day must read back the same.
 */
function isCalendarDate(value: string): boolean {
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
      return Array.isArray(value) && value.every((item) => (field.options ?? []).some((o) => o.value === item)) ? null : 'option';
    case 'checkbox': return typeof value === 'boolean' ? null : 'type';
    case 'number': {
      if (typeof value !== 'number' || !Number.isInteger(value)) return 'number';
      return value < (field.min ?? 0) || value > (field.max ?? 1_000_000) ? 'range' : null;
    }
    case 'products': {
      if (!Array.isArray(value)) return 'type';
      const limit = Math.min(field.maxQuantity ?? 1, 500);
      for (const line of value as ProductLine[]) {
        if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > limit) return 'quantity';
      }
      return null;
    }
    case 'employee': {
      if (typeof value !== 'object' || value === null) return 'type';
      const subject = value as { employeeId?: string; ref?: string };
      if (subject.employeeId) return null;
      return typeof subject.ref === 'string' && subject.ref.trim().length >= 1 && subject.ref.trim().length <= 120 ? null : 'employee';
    }
    case 'access': {
      if (!Array.isArray(value)) return 'type';
      const seen = new Set<string>();
      for (const line of value as AccessLine[]) {
        const label = (line.label ?? '').trim();
        if (label.length < 1 || label.length > 160) return 'label';
        const key = `${line.resourceType}\u001f${label.toLowerCase()}`;
        if (seen.has(key)) return 'incompatible_actions';
        seen.add(key);
      }
      return null;
    }
    default: return null;
  }
}

/** Early feedback only. The database repeats and extends these checks at submission. */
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

/** Applies a position preset: only fields that exist in the form, never anything else. */
export function applyPreset(schema: FormSchema, answers: Answers, presetId: string): Answers {
  const preset = schema.presets?.find((item) => item.id === presetId);
  if (!preset) return answers;
  const known = new Set(schema.sections.flatMap((section) => section.fields.map((field) => field.id)));
  const next: Answers = { ...answers };
  for (const [key, value] of Object.entries(preset.values)) {
    if (known.has(key)) next[key] = value;
  }
  return next;
}

export function fieldLabel(schema: FormSchema, fieldId: string): string {
  for (const section of schema.sections) {
    const field = section.fields.find((item) => item.id === fieldId);
    if (field) return field.label;
  }
  return fieldId;
}
