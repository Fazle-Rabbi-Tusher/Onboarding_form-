// A safe, data-only form builder. It edits titles, sections, questions, options and position
// presets. Conditions, bindings and task rules are kept exactly as they are and shown read-only.
import type { FieldType, FormField, FormPreset, FormSchema, FormSection, ProductLine } from '@shared/forms.ts';
import { Button, CheckField, SelectField, TextAreaField, TextField } from '../../ui/index.tsx';

export const FIELD_TYPES: Array<{ value: FieldType; label: string }> = [
  { value: 'text', label: 'Short text' }, { value: 'textarea', label: 'Long text' }, { value: 'email', label: 'Email address' },
  { value: 'phone', label: 'Phone number' }, { value: 'date', label: 'Date' }, { value: 'select', label: 'Choose one' },
  { value: 'multiselect', label: 'Choose several' }, { value: 'checkbox', label: 'Yes/no tick box' }, { value: 'number', label: 'Whole number' },
  { value: 'products', label: 'Software products' }, { value: 'employee', label: 'Employee' }, { value: 'access', label: 'Access lines' },
  { value: 'info', label: 'Information text (no answer)' },
];
const WITH_OPTIONS: FieldType[] = ['select', 'multiselect', 'access'];
const READ_ONLY_KEYS = ['binding', 'task', 'visibleWhen', 'requiredWhen', 'group'] as const;
const ID_PATTERN = /^[a-z][A-Za-z0-9]{0,39}$/;
const OPTION_PATTERN = /^[a-z0-9_]{1,40}$/;
const SECRET = /(password|passcode|passphrase|secret|token|recovery code|verification code|security code|\bpin\b|one[- ]time code)/;

export const SCHEMA_ERRORS: Record<string, string> = {
  secret_field: 'Forms must never ask for passwords, codes or tokens. Reword or remove the question.',
  schema: 'The form could not be read.', schema_unknown_key: 'The form contains a setting the portal does not support.',
  schema_version: 'The form format version is not supported.', title: 'The form title must be 1 to 120 characters.',
  intro: 'The introduction must be 600 characters or fewer.', sections: 'A form needs 1 to 12 sections.',
  section: 'A section contains a setting the portal does not support.', section_id: 'Each section needs a unique ID: a lowercase letter first, then letters or digits (40 at most).',
  section_title: 'Each section needs a title of 1 to 120 characters.', section_help: 'Section help must be 600 characters or fewer.',
  fields: 'Each section needs 1 to 40 questions.', too_many_fields: 'A form can have 120 questions at most.',
  field: 'A question contains a setting that does not fit its type (information text cannot be required or bound).',
  field_id: 'Each question needs a unique ID: a lowercase letter first, then letters or digits (40 at most).',
  field_type: 'A question has a type the portal does not support.', field_label: 'Each question needs a label of 1 to 240 characters.',
  field_help: 'Question help must be 600 characters or fewer.', field_required: 'The "required" setting must be yes or no.',
  field_max_length: 'Maximum length applies only to text questions and must be 1 to 4000.',
  field_options: 'Choice questions need 1 to 60 options, each with a unique value (lowercase letters, digits, _) and a label.',
  field_range: 'Minimum and maximum apply only to number questions.', field_quantity: 'Maximum quantity applies only to product questions and must be 1 to 500.',
  field_group: 'The removal group can only be used on the leaver form.', binding: 'A question is linked to something this form type does not support.',
  binding_duplicate: 'Two questions are linked to the same item.', binding_missing: 'A question the portal relies on (for example the person’s name) was removed. Restore it or roll back.',
  binding_forwarding: 'The mail forwarding questions must be kept together.', task: 'A task rule is not valid.',
  preset_values: 'A position preset uses a value that is not valid any more (for example an inactive product).',
  schema_too_large: 'The form is too large to save.', condition: 'A show/require condition refers to a question that no longer exists or comes later.',
};

/** Early, friendly checks. The server repeats every one of them and more. */
export function localProblems(schema: FormSchema): string[] {
  const problems: string[] = [];
  const sectionIds = new Set<string>();
  const fieldIds = new Set<string>();
  if (schema.sections.length < 1 || schema.sections.length > 12) problems.push(SCHEMA_ERRORS.sections as string);
  for (const section of schema.sections) {
    if (!ID_PATTERN.test(section.id) || sectionIds.has(section.id)) problems.push(`Section “${section.title}”: ${SCHEMA_ERRORS.section_id}`);
    sectionIds.add(section.id);
    if (!section.title.trim()) problems.push(SCHEMA_ERRORS.section_title as string);
    if (section.fields.length < 1) problems.push(`Section “${section.title}” needs at least one question.`);
    for (const field of section.fields) {
      const name = field.label.trim() || field.id;
      if (!ID_PATTERN.test(field.id) || fieldIds.has(field.id)) problems.push(`“${name}”: ${SCHEMA_ERRORS.field_id}`);
      fieldIds.add(field.id);
      if (!field.label.trim()) problems.push(`Question ${field.id}: needs a label.`);
      if (field.type !== 'info' && SECRET.test(`${field.id} ${field.label}`.toLowerCase())) problems.push(`“${name}”: ${SCHEMA_ERRORS.secret_field}`);
      if (WITH_OPTIONS.includes(field.type)) {
        const values = (field.options ?? []).map((option) => option.value);
        if (values.length === 0 || values.some((value) => !OPTION_PATTERN.test(value)) || new Set(values).size !== values.length
          || (field.options ?? []).some((option) => !option.label.trim())) problems.push(`“${name}”: ${SCHEMA_ERRORS.field_options}`);
      }
    }
  }
  return problems;
}

function move<T>(list: T[], index: number, by: number): T[] {
  const next = [...list];
  const target = index + by;
  if (target < 0 || target >= next.length) return next;
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item as T);
  return next;
}

function uniqueId(base: string, taken: string[]): string {
  let n = 1;
  while (taken.includes(`${base}${n}`)) n += 1;
  return `${base}${n}`;
}

export function allFieldIds(schema: FormSchema): string[] {
  return schema.sections.flatMap((section) => section.fields.map((field) => field.id));
}

function retype(field: FormField, type: FieldType): FormField {
  const next: FormField = { ...field, type };
  if (!WITH_OPTIONS.includes(type)) delete next.options;
  else if (!next.options?.length) next.options = [{ value: 'option_1', label: 'Option 1' }];
  if (type !== 'text' && type !== 'textarea') delete next.maxLength;
  if (type !== 'products') delete next.maxQuantity;
  if (type !== 'number') {
    delete next.min;
    delete next.max;
  }
  if (type === 'info') delete next.required;
  return next;
}

function intOrUndefined(text: string): number | undefined {
  return /^-?\d{1,9}$/.test(text.trim()) ? Number(text.trim()) : undefined;
}

function FieldEditor({ field, index, count, onChange, onMove, onRemove, disabled }: {
  field: FormField; index: number; count: number; disabled?: boolean;
  onChange(field: FormField): void; onMove(by: number): void; onRemove(): void;
}) {
  const kept = READ_ONLY_KEYS.filter((key) => field[key] !== undefined);
  const set = (patch: Partial<FormField>): void => {
    const next = { ...field, ...patch } as FormField & Record<string, unknown>;
    for (const [key, value] of Object.entries(patch)) if (value === undefined) delete next[key];
    onChange(next);
  };
  const options = field.options ?? [];
  return (
    <details className="card stack-s">
      <summary>
        <strong>{field.label || 'Untitled question'}</strong>{' '}
        <span className="muted small">({FIELD_TYPES.find((t) => t.value === field.type)?.label ?? field.type}{field.required ? ', required' : ''}{kept.length ? ', has rules' : ''})</span>
      </summary>
      <div className="row">
        <Button small variant="quiet" disabled={disabled || index === 0} onClick={() => onMove(-1)}>Move up<span className="sr-only"> {field.label}</span></Button>
        <Button small variant="quiet" disabled={disabled || index === count - 1} onClick={() => onMove(1)}>Move down<span className="sr-only"> {field.label}</span></Button>
        <Button small variant="quiet" disabled={disabled || count <= 1 || field.binding !== undefined} onClick={onRemove}>Remove question<span className="sr-only"> {field.label}</span></Button>
      </div>
      {field.binding !== undefined ? <p className="muted small">This question feeds the request record, so it cannot be removed here.</p> : null}
      <div className="grid-2">
        <TextField label="Question ID" help="Lowercase letter first, then letters or digits. Changing it can break conditions and presets." value={field.id} maxLength={40} disabled={disabled} onChange={(id) => set({ id })} />
        <SelectField label="Type" value={field.type} options={FIELD_TYPES} disabled={disabled} onChange={(type) => onChange(retype(field, type as FieldType))} />
      </div>
      <TextField label="Label" value={field.label} maxLength={240} disabled={disabled} onChange={(label) => set({ label })} />
      {field.type !== 'info' ? <TextField label="Help text (optional)" value={field.help ?? ''} maxLength={600} disabled={disabled} onChange={(help) => set({ help: help || undefined })} /> : null}
      {field.type !== 'info' ? <CheckField label="Answer required" checked={field.required === true} disabled={disabled} onChange={(required) => set({ required: required || undefined })} /> : null}
      {field.type === 'text' || field.type === 'textarea' ? (
        <TextField label="Maximum length (optional)" inputMode="numeric" className="short" value={field.maxLength === undefined ? '' : String(field.maxLength)} disabled={disabled}
          onChange={(text) => set({ maxLength: intOrUndefined(text) })} />
      ) : null}
      {field.type === 'products' ? (
        <TextField label="Maximum quantity per product" inputMode="numeric" className="short" value={field.maxQuantity === undefined ? '' : String(field.maxQuantity)} disabled={disabled}
          onChange={(text) => set({ maxQuantity: intOrUndefined(text) })} />
      ) : null}
      {field.type === 'number' ? (
        <div className="grid-2">
          <TextField label="Minimum (optional)" inputMode="numeric" value={field.min === undefined ? '' : String(field.min)} disabled={disabled} onChange={(text) => set({ min: intOrUndefined(text) })} />
          <TextField label="Maximum (optional)" inputMode="numeric" value={field.max === undefined ? '' : String(field.max)} disabled={disabled} onChange={(text) => set({ max: intOrUndefined(text) })} />
        </div>
      ) : null}
      {WITH_OPTIONS.includes(field.type) ? (
        <fieldset className="stack-s">
          <legend>Options</legend>
          {options.map((option, at) => (
            // Options are edited in place; position is their identity while editing.
            <div key={at} className="accessgrid">
              <TextField label={`Option ${at + 1} value`} hideLabel placeholder="value" value={option.value} maxLength={40} disabled={disabled}
                onChange={(value) => set({ options: options.map((o, i) => (i === at ? { ...o, value } : o)) })} />
              <TextField label={`Option ${at + 1} label`} hideLabel placeholder="Label shown to people" value={option.label} maxLength={120} disabled={disabled}
                onChange={(label) => set({ options: options.map((o, i) => (i === at ? { ...o, label } : o)) })} />
              <Button small variant="quiet" disabled={disabled || at === 0} onClick={() => set({ options: move(options, at, -1) })}>Up<span className="sr-only"> option {at + 1}</span></Button>
              <Button small variant="quiet" disabled={disabled || options.length <= 1} onClick={() => set({ options: options.filter((_, i) => i !== at) })}>Remove<span className="sr-only"> option {at + 1}</span></Button>
            </div>
          ))}
          <p className="help">Values are stored with each request: lowercase letters, digits and underscores. Labels are what people see.</p>
          <Button small disabled={disabled || options.length >= 60} onClick={() => set({ options: [...options, { value: uniqueId('option_', options.map((o) => o.value)), label: `Option ${options.length + 1}` }] })}>Add option</Button>
        </fieldset>
      ) : null}
      {kept.length > 0 ? (
        <div className="inforow">
          <p className="small"><strong>Rules kept as they are</strong> (edited by IC Technology only):</p>
          <dl className="dl small">
            {kept.map((key) => (
              <div key={key} className="dl-row"><dt>{key}</dt><dd className="mono pre">{JSON.stringify(field[key])}</dd></div>
            ))}
          </dl>
        </div>
      ) : null}
    </details>
  );
}

export function SectionsEditor({ schema, onChange, disabled }: { schema: FormSchema; onChange(schema: FormSchema): void; disabled?: boolean }) {
  const setSections = (sections: FormSection[]): void => onChange({ ...schema, sections });
  const setSection = (at: number, section: FormSection): void => setSections(schema.sections.map((s, i) => (i === at ? section : s)));
  const newField = (): FormField => ({ id: uniqueId('question', allFieldIds(schema)), type: 'text', label: 'New question' });
  return (
    <div className="stack">
      {schema.sections.map((section, at) => (
        <section key={at} className="formsection stack-s" aria-label={`Section ${at + 1}: ${section.title}`}>
          <div className="row row-between">
            <h3>Section {at + 1}</h3>
            <span className="row">
              <Button small variant="quiet" disabled={disabled || at === 0} onClick={() => setSections(move(schema.sections, at, -1))}>Move up<span className="sr-only"> section {at + 1}</span></Button>
              <Button small variant="quiet" disabled={disabled || at === schema.sections.length - 1} onClick={() => setSections(move(schema.sections, at, 1))}>Move down<span className="sr-only"> section {at + 1}</span></Button>
              <Button small variant="quiet" disabled={disabled || schema.sections.length <= 1 || section.fields.some((f) => f.binding !== undefined)} onClick={() => setSections(schema.sections.filter((_, i) => i !== at))}>Remove section<span className="sr-only"> {at + 1}</span></Button>
            </span>
          </div>
          <div className="grid-2">
            <TextField label="Section title" value={section.title} maxLength={120} disabled={disabled} onChange={(title) => setSection(at, { ...section, title })} />
            <TextField label="Section ID" value={section.id} maxLength={40} disabled={disabled} onChange={(id) => setSection(at, { ...section, id })} />
          </div>
          <TextField label="Section help (optional)" value={section.help ?? ''} maxLength={600} disabled={disabled} onChange={(help) => {
            const next: FormSection = { ...section, help };
            if (!help) delete next.help;
            setSection(at, next);
          }} />
          {section.visibleWhen ? <p className="small inforow">Shown only when: <span className="mono">{JSON.stringify(section.visibleWhen)}</span> (kept as is)</p> : null}
          {section.fields.map((field, index) => (
            <FieldEditor
              key={index} field={field} index={index} count={section.fields.length} disabled={disabled}
              onChange={(next) => setSection(at, { ...section, fields: section.fields.map((f, i) => (i === index ? next : f)) })}
              onMove={(by) => setSection(at, { ...section, fields: move(section.fields, index, by) })}
              onRemove={() => setSection(at, { ...section, fields: section.fields.filter((_, i) => i !== index) })}
            />
          ))}
          <Button small disabled={disabled || section.fields.length >= 40} onClick={() => setSection(at, { ...section, fields: [...section.fields, newField()] })}>Add question</Button>
        </section>
      ))}
      <Button disabled={disabled || schema.sections.length >= 12} onClick={() => setSections([...schema.sections, {
        id: uniqueId('section', schema.sections.map((s) => s.id)), title: 'New section', fields: [newField()],
      }])}>Add section</Button>
    </div>
  );
}

const PRESET_TYPES: FieldType[] = ['text', 'textarea', 'email', 'phone', 'date', 'select', 'multiselect', 'checkbox', 'number', 'products'];

function PresetValue({ field, value, catalogue, disabled, onChange }: {
  field: FormField; value: unknown; catalogue: Array<{ id: string; name: string }>; disabled?: boolean; onChange(value: unknown): void;
}) {
  const label = `Default for ${field.label}`;
  switch (field.type) {
    case 'checkbox':
      return <CheckField label={label} checked={value === true} disabled={disabled} onChange={onChange} />;
    case 'select':
      return <SelectField label={label} value={typeof value === 'string' ? value : ''} placeholder="Choose…" options={field.options ?? []} disabled={disabled} onChange={(v) => onChange(v || undefined)} />;
    case 'number':
      return <TextField label={label} inputMode="numeric" value={typeof value === 'number' ? String(value) : ''} disabled={disabled} onChange={(t) => onChange(intOrUndefined(t))} />;
    case 'multiselect': {
      const chosen = Array.isArray(value) ? (value as string[]) : [];
      return (
        <fieldset><legend>{label}</legend>
          {(field.options ?? []).map((option) => (
            <CheckField key={option.value} label={option.label} checked={chosen.includes(option.value)} disabled={disabled}
              onChange={(on) => onChange(on ? [...chosen, option.value] : chosen.filter((v) => v !== option.value))} />
          ))}
        </fieldset>
      );
    }
    case 'products': {
      const lines = Array.isArray(value) ? (value as ProductLine[]) : [];
      return (
        <fieldset><legend>{label}</legend>
          {catalogue.length === 0 ? <p className="muted small">No products available.</p> : null}
          {catalogue.map((item) => (
            <CheckField key={item.id} label={item.name} checked={lines.some((l) => l.productId === item.id)} disabled={disabled}
              onChange={(on) => onChange(on ? [...lines, { productId: item.id, quantity: 1 }] : lines.filter((l) => l.productId !== item.id))} />
          ))}
        </fieldset>
      );
    }
    case 'textarea':
      return <TextAreaField label={label} value={typeof value === 'string' ? value : ''} disabled={disabled} onChange={(t) => onChange(t || undefined)} />;
    default:
      return <TextField label={label} type={field.type === 'date' ? 'date' : 'text'} value={typeof value === 'string' ? value : ''} disabled={disabled} onChange={(t) => onChange(t || undefined)} />;
  }
}

export function PresetsEditor({ schema, catalogue, onChange, disabled }: {
  schema: FormSchema; catalogue: Array<{ id: string; name: string }>; onChange(schema: FormSchema): void; disabled?: boolean;
}) {
  const presets = schema.presets ?? [];
  const fields = schema.sections.flatMap((s) => s.fields).filter((f) => PRESET_TYPES.includes(f.type));
  const setPresets = (next: FormPreset[]): void => {
    const copy: FormSchema = { ...schema, presets: next };
    if (next.length === 0) delete copy.presets;
    onChange(copy);
  };
  const setPreset = (at: number, preset: FormPreset): void => setPresets(presets.map((p, i) => (i === at ? preset : p)));
  return (
    <div className="stack-s">
      <p className="muted">A position preset fills in usual answers (for example the software a drafter needs). People can change anything afterwards.</p>
      {presets.map((preset, at) => {
        const used = Object.keys(preset.values);
        const free = fields.filter((f) => !used.includes(f.id));
        return (
          <fieldset key={at} className="stack-s">
            <legend>Preset {at + 1}: {preset.label || 'Untitled'}</legend>
            <div className="grid-2">
              <TextField label="Preset ID" value={preset.id} maxLength={40} disabled={disabled} onChange={(id) => setPreset(at, { ...preset, id })} />
              <TextField label="Position name" value={preset.label} maxLength={120} disabled={disabled} onChange={(label) => setPreset(at, { ...preset, label })} />
            </div>
            {used.map((fieldId) => {
              const field = fields.find((f) => f.id === fieldId);
              const remove = (): void => {
                const values = { ...preset.values };
                delete values[fieldId];
                setPreset(at, { ...preset, values });
              };
              return (
                <div key={fieldId} className="row">
                  <div className="grow">
                    {field ? (
                      <PresetValue field={field} value={preset.values[fieldId]} catalogue={catalogue} disabled={disabled}
                        onChange={(value) => setPreset(at, { ...preset, values: { ...preset.values, [fieldId]: value === undefined ? null : value } })} />
                    ) : <p className="small">{fieldId}: <span className="mono">{JSON.stringify(preset.values[fieldId])}</span> <span className="muted">(kept as is)</span></p>}
                  </div>
                  <Button small variant="quiet" disabled={disabled} onClick={remove}>Remove<span className="sr-only"> default for {field?.label ?? fieldId}</span></Button>
                </div>
              );
            })}
            {free.length > 0 ? (
              <SelectField label="Add a default for" value="" placeholder="Choose a question…" disabled={disabled}
                options={free.map((f) => ({ value: f.id, label: f.label }))}
                onChange={(fieldId) => {
                  if (fieldId) setPreset(at, { ...preset, values: { ...preset.values, [fieldId]: null } });
                }} />
            ) : null}
            <Button small variant="quiet" disabled={disabled} onClick={() => setPresets(presets.filter((_, i) => i !== at))}>Remove preset {at + 1}</Button>
          </fieldset>
        );
      })}
      <Button small disabled={disabled} onClick={() => setPresets([...presets, { id: uniqueId('position', presets.map((p) => p.id)), label: 'New position', values: {} }])}>Add position preset</Button>
    </div>
  );
}

/** Blank defaults (null) are dropped before saving so a preset never sets an empty answer. */
export function cleanSchema(schema: FormSchema): FormSchema {
  if (!schema.presets) return schema;
  return {
    ...schema,
    presets: schema.presets.map((preset) => ({
      ...preset,
      values: Object.fromEntries(Object.entries(preset.values).filter(([, value]) => value !== null && value !== undefined && !(Array.isArray(value) && value.length === 0))),
    })),
  };
}
