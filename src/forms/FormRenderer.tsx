// Draws a form from its data description. Field labels, help and options come from the form;
// nothing in a form can run code or inject markup.
import { useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  LIST_MAX_ITEMS, LIST_MAX_ITEM_LENGTH, NOT_APPLICABLE, answerText, walk,
  type AccessLine, type Answers, type FormField, type FormSchema, type LicenceLine,
} from '@shared/forms.ts';
import { describeField } from '../lib/format.ts';
import { Button, CheckField, SelectField, TextAreaField, TextField } from '../ui/index.tsx';

export interface Licence {
  id: string;
  name: string;
  total: number;
  used: number;
  free: number;
}

interface Props {
  schema: FormSchema;
  answers: Answers;
  errors: Record<string, string>;
  licences: Licence[];
  disabled?: boolean;
  /** The section to show: one screen of the step-by-step form. */
  section: string;
  /** Shown between the section's heading and its questions. */
  lead?: ReactNode;
  onChange(fieldId: string, value: unknown): void;
}

/** The message for a field's problem, worded for that kind of field. */
export function fieldMessage(field: FormField | undefined, code: string): string {
  if (code === 'required' && field?.type === 'list' && field.notApplicable) return 'Add at least one, or choose Not applicable.';
  return describeField(code);
}

/** Short answers sit two to a row; everything else takes the row. */
const HALF_WIDTH: ReadonlySet<string> = new Set(['text', 'email', 'phone', 'date', 'select', 'number']);

function seatsText(field: FormField, licence: Licence): string {
  if (field.effect === 'take') return licence.free > 0 ? `${licence.free} of ${licence.total} free` : 'None free';
  return `${licence.used} of ${licence.total} in use`;
}

function LicencesField({ field, value, error, licences, disabled, onChange }: {
  field: FormField; value: LicenceLine[]; error?: string; licences: Licence[]; disabled?: boolean; onChange(value: LicenceLine[]): void;
}) {
  const id = useId();
  const maxQuantity = Math.min(field.maxQuantity ?? 1, 500);
  const quantityOf = (licenceId: string): number => value.find((line) => line.licenceId === licenceId)?.quantity ?? 0;
  const set = (licenceId: string, quantity: number): void => {
    const rest = value.filter((line) => line.licenceId !== licenceId);
    onChange(quantity > 0 ? [...rest, { licenceId, quantity }] : rest);
  };
  return (
    <fieldset aria-describedby={error ? `${id}-error` : undefined}>
      <legend>{field.label}{field.required ? <span className="req" aria-hidden="true">*</span> : null}</legend>
      {field.help ? <p className="help">{field.help}</p> : null}
      {licences.length === 0 ? <p className="muted">IC Technology has not set up any licences for your company yet.</p> : null}
      <div className="stack-s">
        {licences.map((licence) => {
          const quantity = quantityOf(licence.id);
          // A seat can only be taken when one is free (unless it is already chosen).
          const full = field.effect === 'take' && licence.free <= 0 && quantity === 0;
          return (
            <div key={licence.id} className="linegrid">
              <CheckField
                label={`${licence.name} — ${seatsText(field, licence)}`}
                checked={quantity > 0} disabled={disabled || full} onChange={(checked) => set(licence.id, checked ? 1 : 0)}
              />
              {maxQuantity > 1 && quantity > 0 ? (
                <TextField
                  label={`How many ${licence.name}`} hideLabel type="number" inputMode="numeric" min={1} max={maxQuantity} disabled={disabled}
                  value={String(quantity)} onChange={(text) => set(licence.id, Math.max(1, Math.min(maxQuantity, Number.parseInt(text, 10) || 1)))}
                />
              ) : <span />}
              <span />
            </div>
          );
        })}
      </div>
      {error ? <p className="err" id={`${id}-error`}><span aria-hidden="true">⚠ </span>{error}</p> : null}
    </fieldset>
  );
}

/**
 * Several short entries: type one and press Enter (or Add); each becomes a removable chip.
 * Where the form allows it, "Not applicable" answers the question instead.
 */
function ListField({ field, required, value, error, disabled, onChange }: {
  field: FormField; required: boolean; value: unknown; error?: string; disabled?: boolean; onChange(value: unknown): void;
}) {
  const id = useId();
  const [draft, setDraft] = useState('');
  const [said, setSaid] = useState('');
  const notApplicable = value === NOT_APPLICABLE;
  const items = Array.isArray(value) ? (value as string[]) : [];
  const full = items.length >= LIST_MAX_ITEMS;
  const describedBy = [field.help ? `${id}-help` : null, error ? `${id}-error` : null].filter(Boolean).join(' ') || undefined;

  const add = (): void => {
    const text = draft.replace(/\s+/g, ' ').trim();
    if (!text || full) return;
    setDraft('');
    if (items.some((item) => item.toLowerCase() === text.toLowerCase())) {
      setSaid(`${text} is already listed.`);
      return;
    }
    onChange([...items, text]);
    setSaid(`Added ${text}.`);
  };
  const remove = (item: string): void => {
    const rest = items.filter((entry) => entry !== item);
    onChange(rest.length > 0 ? rest : undefined);
    setSaid(`Removed ${item}.`);
    document.getElementById(`${id}-input`)?.focus();
  };
  const onKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter') return;
    // Enter adds the entry; it must not submit the step.
    event.preventDefault();
    add();
  };

  return (
    <div className="field listfield">
      <label htmlFor={`${id}-input`} id={`${id}-label`}>
        {field.label}
        {required ? <span className="req" aria-hidden="true" /> : <span className="opt" aria-hidden="true">Optional</span>}
      </label>
      <div className={`listbox${error ? ' invalid' : ''}${notApplicable ? ' na' : ''}`}>
        {items.length > 0 ? (
          <ul className="chips" aria-label={`${field.label}: added`}>
            {items.map((item) => (
              <li key={item} className="chip">
                <span>{item}</span>
                <button type="button" className="chip-x" disabled={disabled} onClick={() => remove(item)} aria-label={`Remove ${item}`}>×</button>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="listentry">
          <input
            id={`${id}-input`} className="listinput" value={notApplicable ? '' : draft} maxLength={LIST_MAX_ITEM_LENGTH}
            placeholder={notApplicable ? 'Marked as not applicable' : full ? 'This list is full' : field.placeholder}
            disabled={disabled || notApplicable || full} required={required && items.length === 0 && !notApplicable}
            aria-invalid={error ? true : undefined} aria-describedby={describedBy}
            onChange={(event) => setDraft(event.target.value)} onKeyDown={onKey}
            // A typed entry that was never added would otherwise be lost on Continue.
            onBlur={add}
          />
          <button type="button" className="listadd" disabled={disabled || notApplicable || full || !draft.trim()} onClick={add}>
            <span aria-hidden="true">+ </span>Add<span className="sr-only"> to {field.label}</span>
          </button>
        </div>
      </div>
      <div className="listfoot">
        {field.help ? <p className="help" id={`${id}-help`}>{field.help}</p> : <span />}
        {field.notApplicable ? (
          <button
            type="button" className="natoggle" aria-pressed={notApplicable} disabled={disabled}
            onClick={() => {
              setDraft('');
              onChange(notApplicable ? undefined : NOT_APPLICABLE);
              setSaid(notApplicable ? `${field.label} needs answers again.` : `${field.label} marked as not applicable.`);
            }}
          >
            <span aria-hidden="true">{notApplicable ? '✓ ' : ''}</span>Not applicable<span className="sr-only"> for {field.label}</span>
          </button>
        ) : null}
      </div>
      {error ? <p className="err" id={`${id}-error`}><span aria-hidden="true">⚠ </span>{error}</p> : null}
      <p className="sr-only" role="status">{said}</p>
    </div>
  );
}

function AccessField({ field, value, error, disabled, onChange }: {
  field: FormField; value: AccessLine[]; error?: string; disabled?: boolean; onChange(value: AccessLine[]): void;
}) {
  const options = field.options ?? [];
  const update = (index: number, patch: Partial<AccessLine>): void => {
    onChange(value.map((line, at) => (at === index ? { ...line, ...patch } : line)));
  };
  return (
    <fieldset>
      <legend>{field.label}{field.required ? <span className="req" aria-hidden="true">*</span> : null}</legend>
      {field.help ? <p className="help">{field.help}</p> : null}
      <div className="stack-s">
        {value.map((line, index) => (
          // Rows have no identity of their own; position is the stable key while editing.
          <div key={index} className="accessgrid">
            <SelectField label={`Line ${index + 1} action`} hideLabel value={line.action} disabled={disabled} onChange={(action) => update(index, { action: action === 'remove' ? 'remove' : 'add' })} options={[{ value: 'add', label: 'Add' }, { value: 'remove', label: 'Remove' }]} />
            <SelectField label={`Line ${index + 1} type`} hideLabel value={line.resourceType} disabled={disabled} onChange={(resourceType) => update(index, { resourceType })} options={options} />
            <TextField label={`Line ${index + 1} name`} hideLabel value={line.label} maxLength={160} disabled={disabled} onChange={(label) => update(index, { label })} placeholder="Name of the group, site, mailbox or system" />
            <Button small variant="quiet" disabled={disabled} onClick={() => onChange(value.filter((_, at) => at !== index))}>Remove<span className="sr-only"> line {index + 1}</span></Button>
          </div>
        ))}
      </div>
      <p>
        <Button small disabled={disabled || value.length >= 40 || options.length === 0} onClick={() => onChange([...value, { action: 'add', resourceType: options[0]?.value ?? '', label: '' }])}>Add a line</Button>
      </p>
      {error ? <p className="err"><span aria-hidden="true">⚠ </span>{error}</p> : null}
    </fieldset>
  );
}

function FieldControl({ field, required, answers, error, licences, disabled, onChange }: {
  field: FormField; required: boolean; answers: Answers; error?: string; licences: Licence[]; disabled?: boolean;
  onChange(fieldId: string, value: unknown): void;
}) {
  const raw = answers[field.id];
  const text = typeof raw === 'string' ? raw : '';
  const message = error ? fieldMessage(field, error) : undefined;
  const set = (value: unknown): void => onChange(field.id, value);
  const withRequired = { ...field, required };
  switch (field.type) {
    case 'info':
      return <p className="inforow">{field.label}</p>;
    case 'text':
      return <TextField label={field.label} help={field.help} required={required} error={message} disabled={disabled} value={text} maxLength={Math.min(field.maxLength ?? 200, 500)} onChange={set} />;
    case 'email':
      return <TextField label={field.label} help={field.help} required={required} error={message} disabled={disabled} value={text} type="email" inputMode="email" autoComplete="off" maxLength={254} onChange={set} />;
    case 'phone':
      return <TextField label={field.label} help={field.help} required={required} error={message} disabled={disabled} value={text} type="tel" inputMode="tel" autoComplete="off" maxLength={24} className="short" onChange={set} />;
    case 'date':
      return <TextField label={field.label} help={field.help} required={required} error={message} disabled={disabled} value={text} type="date" className="short" onChange={set} />;
    case 'textarea':
      return <TextAreaField label={field.label} help={field.help} required={required} error={message} disabled={disabled} value={text} maxLength={Math.min(field.maxLength ?? 2000, 4000)} onChange={set} />;
    case 'number':
      return (
        <TextField
          label={field.label} help={field.help} required={required} error={message} disabled={disabled} type="number" inputMode="numeric" className="short"
          min={field.min ?? 0} max={field.max} value={typeof raw === 'number' ? String(raw) : ''}
          onChange={(value) => set(value === '' || Number.isNaN(Number.parseInt(value, 10)) ? undefined : Number.parseInt(value, 10))}
        />
      );
    case 'select':
      return <SelectField label={field.label} help={field.help} required={required} error={message} disabled={disabled} value={text} placeholder="Choose…" options={field.options ?? []} onChange={(value) => set(value || undefined)} />;
    case 'checkbox':
      return <CheckField label={field.label} help={field.help} error={message} disabled={disabled} checked={raw === true} onChange={set} />;
    case 'multiselect': {
      const chosen = Array.isArray(raw) ? (raw as string[]) : [];
      return (
        <fieldset>
          <legend>{field.label}{required ? <span className="req" aria-hidden="true">*</span> : null}</legend>
          {field.help ? <p className="help">{field.help}</p> : null}
          {(field.options ?? []).map((option) => (
            <CheckField key={option.value} label={option.label} disabled={disabled} checked={chosen.includes(option.value)} onChange={(checked) => set(checked ? [...chosen, option.value] : chosen.filter((item) => item !== option.value))} />
          ))}
          {message ? <p className="err"><span aria-hidden="true">⚠ </span>{message}</p> : null}
        </fieldset>
      );
    }
    case 'licences':
      return <LicencesField field={withRequired} value={Array.isArray(raw) ? (raw as LicenceLine[]) : []} error={message} licences={licences} disabled={disabled} onChange={set} />;
    case 'list':
      return (
        <ListField
          field={field} required={required} value={raw} disabled={disabled} onChange={set}
          error={message}
        />
      );
    case 'access':
      return <AccessField field={withRequired} value={Array.isArray(raw) ? (raw as AccessLine[]) : []} error={message} disabled={disabled} onChange={set} />;
    default:
      return null;
  }
}

export function FormSection({ schema, answers, errors, licences, disabled, section, lead, onChange }: Props) {
  const { states } = walk(schema, answers);
  const current = schema.sections.find((item) => item.id === section);
  if (!current) return null;
  const fields = states.filter((state) => state.section.id === section && state.visible);
  const questions = fields.filter((state) => state.field.type !== 'info').length;
  return (
    <section className="stepscreen" aria-labelledby={`section-${current.id}`}>
      <h2 id={`section-${current.id}`} className="step-title" tabIndex={-1}>{current.title}</h2>
      {current.help ? <p className="step-desc">{current.help}</p> : null}
      {lead}
      <div className="fieldgrid">
        {fields.map((state) => (
          <div key={state.field.id} id={`field-${state.field.id}`} className={questions > 1 && HALF_WIDTH.has(state.field.type) ? 'cell' : 'cell cell-wide'}>
            <FieldControl
              field={state.field} required={state.required} answers={answers} error={errors[state.field.id]}
              licences={licences} disabled={disabled} onChange={onChange}
            />
          </div>
        ))}
      </div>
    </section>
  );
}

/** Read-only answers for one or all sections. */
export function AnswerSummary({ schema, answers, licenceName, hideTitles }: {
  schema: FormSchema; answers: Answers; licenceName(id: string): string; hideTitles?: boolean;
}) {
  return (
    <>
      {schema.sections.map((section) => {
        const rows = section.fields.filter((field) => field.type !== 'info' && field.id in answers);
        if (rows.length === 0) return null;
        return (
          <div key={section.id} className="stack-s">
            {hideTitles ? null : <h3>{section.title}</h3>}
            <dl className="dl">
              {rows.map((field) => (
                <div key={field.id} className="dl-row">
                  <dt>{field.label}</dt>
                  <dd className="pre">{answerText(field, answers[field.id], licenceName)}</dd>
                </div>
              ))}
            </dl>
          </div>
        );
      })}
    </>
  );
}
