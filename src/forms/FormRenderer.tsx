// Draws a published form from its data description. Field labels, help and options come
// from the form; nothing in a form can run code or inject markup.
import { useId, useState, type ReactNode } from 'react';
import {
  walk, type AccessLine, type Answers, type FormField, type FormSchema, type ProductLine,
} from '@shared/forms.ts';
import { useApi } from '../lib/query.ts';
import { describeField } from '../lib/format.ts';
import { Button, CheckField, SelectField, TextAreaField, TextField } from '../ui/index.tsx';

export interface CatalogueItem {
  id: string;
  name: string;
  vendor: string;
  model: string;
  requestable: boolean;
  /** Free seats where the person may see them; null when unknown or not tracked. */
  available?: number | null;
  status?: string;
}

interface Props {
  schema: FormSchema;
  answers: Answers;
  errors: Record<string, string>;
  catalogue: CatalogueItem[];
  canSearchEmployees: boolean;
  disabled?: boolean;
  /**
   * Render only this section, as one screen of a step-by-step form: a large heading that can
   * take focus, then the questions in a two-column grid.
   */
  onlySection?: string;
  /** Shown between the section's heading and its questions on a step-by-step screen. */
  lead?: ReactNode;
  onChange(fieldId: string, value: unknown): void;
}

/** Short answers sit two to a row on a step-by-step screen; everything else takes the row. */
const HALF_WIDTH: ReadonlySet<string> = new Set(['text', 'email', 'phone', 'date', 'select', 'number']);

function availability(item: CatalogueItem): string {
  if (item.model !== 'seat') return 'No seat limit';
  if (item.status && item.status !== 'verified') return 'Availability not verified';
  if (item.available === null || item.available === undefined) return 'Availability not shown';
  return item.available > 0 ? `${item.available} free` : 'None free';
}

function ProductsField({ field, value, error, catalogue, disabled, onChange }: {
  field: FormField; value: ProductLine[]; error?: string; catalogue: CatalogueItem[]; disabled?: boolean; onChange(value: ProductLine[]): void;
}) {
  const id = useId();
  const maxQuantity = Math.min(field.maxQuantity ?? 1, 500);
  const anyProduct = field.binding === 'licenceReturn' || field.binding === 'purchase';
  const items = catalogue.filter((item) => anyProduct || item.requestable);
  const quantityOf = (productId: string): number => value.find((line) => line.productId === productId)?.quantity ?? 0;
  const set = (productId: string, quantity: number): void => {
    const rest = value.filter((line) => line.productId !== productId);
    onChange(quantity > 0 ? [...rest, { productId, quantity }] : rest);
  };
  return (
    <fieldset aria-describedby={error ? `${id}-error` : undefined}>
      <legend>{field.label}{field.required ? <span className="req" aria-hidden="true">*</span> : null}</legend>
      {field.help ? <p className="help">{field.help}</p> : null}
      {items.length === 0 ? <p className="muted">No products are set up for this company yet.</p> : null}
      <div className="stack-s">
        {items.map((item) => {
          const quantity = quantityOf(item.id);
          const label = `${item.name} (${item.vendor})`;
          return (
            <div key={item.id} className="linegrid">
              <CheckField
                label={`${label} — ${field.binding === 'software' ? availability(item) : item.model === 'seat' ? 'per seat' : 'no seat limit'}`}
                checked={quantity > 0} disabled={disabled} onChange={(checked) => set(item.id, checked ? 1 : 0)}
              />
              {maxQuantity > 1 && quantity > 0 ? (
                <TextField
                  label={`Quantity of ${item.name}`} hideLabel type="number" inputMode="numeric" min={1} max={maxQuantity} disabled={disabled}
                  value={String(quantity)} onChange={(text) => set(item.id, Math.max(1, Math.min(maxQuantity, Number.parseInt(text, 10) || 1)))}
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

interface EmployeeHit {
  id: string;
  name: string;
  employeeRef: string;
  jobTitle: string | null;
  workEmail: string | null;
}

function EmployeeField({ field, value, error, canSearch, disabled, onChange }: {
  field: FormField; value: { employeeId?: string; ref?: string } | undefined; error?: string; canSearch: boolean; disabled?: boolean;
  onChange(value: { employeeId: string } | { ref: string } | undefined): void;
}) {
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<EmployeeHit | null>(null);
  const search = useApi<{ employees: EmployeeHit[] }>(canSearch && query.trim().length >= 2 ? '/employees' : null, { query: query.trim() });

  if (!canSearch) {
    return (
      <TextField
        label={field.label} required={field.required} disabled={disabled} error={error} maxLength={120} autoComplete="off"
        help={`${field.help ?? 'Enter the exact employee number or work email address.'} For privacy, the portal does not confirm whether a person was found.`}
        value={value?.ref ?? ''} onChange={(text) => onChange(text.trim() ? { ref: text } : undefined)}
      />
    );
  }
  return (
    <fieldset>
      <legend>{field.label}{field.required ? <span className="req" aria-hidden="true">*</span> : null}</legend>
      {chosen && value?.employeeId === chosen.id ? (
        <p>
          <strong>{chosen.name}</strong> <span className="muted">({chosen.employeeRef}{chosen.jobTitle ? `, ${chosen.jobTitle}` : ''})</span>{' '}
          <button type="button" className="link" disabled={disabled} onClick={() => {
            setChosen(null);
            onChange(undefined);
          }}>Change</button>
        </p>
      ) : (
        <div className="stack-s">
          <TextField label="Search by name, employee number or email" value={query} onChange={setQuery} autoComplete="off" maxLength={80} disabled={disabled} />
          {search.data?.employees.length === 0 ? <p className="muted">No matching employee.</p> : null}
          {search.data?.employees.map((hit) => (
            <div key={hit.id} className="row">
              <span className="grow">{hit.name} <span className="muted">({hit.employeeRef}{hit.jobTitle ? `, ${hit.jobTitle}` : ''})</span></span>
              <Button small disabled={disabled} onClick={() => {
                setChosen(hit);
                onChange({ employeeId: hit.id });
              }}>Select<span className="sr-only"> {hit.name}</span></Button>
            </div>
          ))}
        </div>
      )}
      {error ? <p className="err"><span aria-hidden="true">⚠ </span>{error}</p> : null}
    </fieldset>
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
            <TextField label={`Line ${index + 1} resource name`} hideLabel value={line.label} maxLength={160} disabled={disabled} onChange={(label) => update(index, { label })} placeholder="Name of the group, site, mailbox or system" />
            <Button small variant="quiet" disabled={disabled} onClick={() => onChange(value.filter((_, at) => at !== index))}>Remove<span className="sr-only"> line {index + 1}</span></Button>
          </div>
        ))}
      </div>
      <p>
        <Button small disabled={disabled || value.length >= 40 || options.length === 0} onClick={() => onChange([...value, { action: 'add', resourceType: options[0]?.value ?? '', label: '' }])}>Add an access line</Button>
      </p>
      {error ? <p className="err"><span aria-hidden="true">⚠ </span>{error}</p> : null}
    </fieldset>
  );
}

function FieldControl({ field, required, answers, error, catalogue, canSearchEmployees, disabled, onChange }: {
  field: FormField; required: boolean; answers: Answers; error?: string; catalogue: CatalogueItem[]; canSearchEmployees: boolean; disabled?: boolean;
  onChange(fieldId: string, value: unknown): void;
}) {
  const raw = answers[field.id];
  const text = typeof raw === 'string' ? raw : '';
  const message = error ? describeField(error) : undefined;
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
    case 'products':
      return <ProductsField field={withRequired} value={Array.isArray(raw) ? (raw as ProductLine[]) : []} error={message} catalogue={catalogue} disabled={disabled} onChange={set} />;
    case 'employee':
      return <EmployeeField field={withRequired} value={raw as { employeeId?: string; ref?: string } | undefined} error={message} canSearch={canSearchEmployees} disabled={disabled} onChange={set} />;
    case 'access':
      return <AccessField field={withRequired} value={Array.isArray(raw) ? (raw as AccessLine[]) : []} error={message} disabled={disabled} onChange={set} />;
    default:
      return null;
  }
}

export function FormRenderer({ schema, answers, errors, catalogue, canSearchEmployees, disabled, onlySection, lead, onChange }: Props) {
  const { states } = walk(schema, answers);
  return (
    <>
      {schema.sections.map((section) => {
        if (onlySection !== undefined && section.id !== onlySection) return null;
        const fields = states.filter((state) => state.section.id === section.id && state.visible);
        if (fields.length === 0) return null;
        if (onlySection !== undefined) {
          const questions = fields.filter((state) => state.field.type !== 'info').length;
          return (
            <section key={section.id} className="stepscreen" aria-labelledby={`section-${section.id}`}>
              <h2 id={`section-${section.id}`} className="step-title" tabIndex={-1}>{section.title}</h2>
              {section.help ? <p className="step-desc">{section.help}</p> : null}
              {lead}
              <div className="fieldgrid">
                {fields.map((state) => (
                  <div key={state.field.id} id={`field-${state.field.id}`} className={questions > 1 && HALF_WIDTH.has(state.field.type) ? 'cell' : 'cell cell-wide'}>
                    <FieldControl
                      field={state.field} required={state.required} answers={answers} error={errors[state.field.id]}
                      catalogue={catalogue} canSearchEmployees={canSearchEmployees} disabled={disabled} onChange={onChange}
                    />
                  </div>
                ))}
              </div>
            </section>
          );
        }
        return (
          <section key={section.id} className="formsection stack" aria-labelledby={`section-${section.id}`}>
            <h2 id={`section-${section.id}`} tabIndex={onlySection !== undefined ? -1 : undefined}>{section.title}</h2>
            {section.help ? <p className="muted">{section.help}</p> : null}
            {fields.map((state) => (
              <div key={state.field.id} id={`field-${state.field.id}`}>
                <FieldControl
                  field={state.field} required={state.required} answers={answers} error={errors[state.field.id]}
                  catalogue={catalogue} canSearchEmployees={canSearchEmployees} disabled={disabled} onChange={onChange}
                />
              </div>
            ))}
          </section>
        );
      })}
    </>
  );
}

/** Read-only rendering of submitted answers against the form version they were given for. */
export function AnswerSummary({ schema, answers, productName, hideTitles }: {
  schema: FormSchema; answers: Answers; productName(id: string): string;
  /** Leave out the section headings, for a caller that draws its own. */
  hideTitles?: boolean;
}) {
  const show = (field: FormField, value: unknown): string => {
    if (value === null || value === undefined || value === '') return '—';
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (field.type === 'select') return field.options?.find((option) => option.value === value)?.label ?? String(value);
    if (field.type === 'multiselect' && Array.isArray(value)) return value.map((item) => field.options?.find((option) => option.value === item)?.label ?? String(item)).join(', ');
    if (field.type === 'products' && Array.isArray(value)) return (value as ProductLine[]).map((line) => `${productName(line.productId)}${line.quantity > 1 ? ` × ${line.quantity}` : ''}`).join(', ') || '—';
    if (field.type === 'access' && Array.isArray(value)) return (value as AccessLine[]).map((line) => `${line.action === 'add' ? 'Add' : 'Remove'} ${field.options?.find((option) => option.value === line.resourceType)?.label ?? line.resourceType}: ${line.label}`).join('; ') || '—';
    if (field.type === 'employee' && typeof value === 'object') return (value as { ref?: string }).ref ?? 'Selected employee';
    if (field.type === 'date' && typeof value === 'string') {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
      return match ? `${match[3]}/${match[2]}/${match[1]}` : value;
    }
    return typeof value === 'object' ? '—' : String(value);
  };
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
                  <dd className="pre">{show(field, answers[field.id])}</dd>
                </div>
              ))}
            </dl>
          </div>
        );
      })}
    </>
  );
}
