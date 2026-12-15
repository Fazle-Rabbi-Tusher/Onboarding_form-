// Small accessible building blocks. Every control has a visible label, errors are tied to
// their field, and nothing depends on colour alone.
import {
  useCallback, useEffect, useId, useRef, useState,
  type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes,
} from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import { ApiError } from '../lib/api.ts';
import { describeError } from '../lib/format.ts';

type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export function Spinner({ label = 'Loading' }: { label?: string }) {
  return (
    <span role="status">
      <span className="spinner" aria-hidden="true" /> <span className="sr-only">{label}</span>
    </span>
  );
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'danger' | 'quiet';
  small?: boolean;
  busy?: boolean;
}

export function Button({ variant = 'secondary', small, busy, children, className, disabled, type, ...rest }: ButtonProps) {
  return (
    <button
      type={type ?? 'button'}
      className={`btn btn-${variant}${small ? ' btn-small' : ''}${className ? ` ${className}` : ''}`}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...rest}
    >
      {busy ? <span className="spinner" aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

export function Banner({ tone = 'info', title, children, live }: { tone?: Exclude<Tone, 'neutral'>; title?: string; children?: ReactNode; live?: boolean }) {
  return (
    <div className={`banner banner-${tone}`} role={tone === 'danger' ? 'alert' : live ? 'status' : undefined}>
      {title ? <p><strong>{title}</strong></p> : null}
      {children}
    </div>
  );
}

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  return <Banner tone="danger"><p>{describeError(error)}</p></Banner>;
}

export function PageHeader({ title, children, actions, eyebrow }: { title: string; children?: ReactNode; actions?: ReactNode; eyebrow?: string }) {
  useEffect(() => {
    document.title = `${title} · IC Technology client portal`;
  }, [title]);
  return (
    <div className="pagehead">
      <div>
        {eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
        <h1 tabIndex={-1} id="page-title">{title}</h1>
        {children ? <p>{children}</p> : null}
      </div>
      {actions ? <div className="row">{actions}</div> : null}
    </div>
  );
}

export function Card({ title, children, actions }: { title?: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="card stack-s">
      {title || actions ? (
        <div className="row row-between">
          {title ? <h2>{title}</h2> : <span />}
          {actions ? <div className="row">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

interface FieldShell {
  label: string;
  help?: string;
  error?: string | null;
  required?: boolean;
  hideLabel?: boolean;
}

function useFieldIds(help?: string, error?: string | null) {
  const id = useId();
  const helpId = help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [helpId, errorId].filter(Boolean).join(' ') || undefined;
  return { id, helpId, errorId, describedBy };
}

function FieldFrame({ shell, ids, children }: { shell: FieldShell; ids: ReturnType<typeof useFieldIds>; children: ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={ids.id} className={shell.hideLabel ? 'sr-only' : undefined}>
        {shell.label}
        {shell.required ? <span className="req" aria-hidden="true">*</span> : null}
      </label>
      {shell.help ? <p className="help" id={ids.helpId}>{shell.help}</p> : null}
      {children}
      {shell.error ? <p className="err" id={ids.errorId}><span aria-hidden="true">⚠ </span>{shell.error}</p> : null}
    </div>
  );
}

type TextProps = FieldShell & Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> & { value: string; onChange(value: string): void };

export function TextField({ label, help, error, required, hideLabel, value, onChange, className, ...rest }: TextProps) {
  const ids = useFieldIds(help, error);
  return (
    <FieldFrame shell={{ label, help, error, required, hideLabel }} ids={ids}>
      <input
        id={ids.id} className={`input${className ? ` ${className}` : ''}`} value={value} required={required}
        aria-invalid={error ? true : undefined} aria-describedby={ids.describedBy}
        onChange={(event) => onChange(event.target.value)} {...rest}
      />
    </FieldFrame>
  );
}

type AreaProps = FieldShell & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'onChange' | 'value'> & { value: string; onChange(value: string): void };

export function TextAreaField({ label, help, error, required, hideLabel, value, onChange, ...rest }: AreaProps) {
  const ids = useFieldIds(help, error);
  return (
    <FieldFrame shell={{ label, help, error, required, hideLabel }} ids={ids}>
      <textarea
        id={ids.id} className="textarea" value={value} required={required}
        aria-invalid={error ? true : undefined} aria-describedby={ids.describedBy}
        onChange={(event) => onChange(event.target.value)} {...rest}
      />
    </FieldFrame>
  );
}

export interface Option {
  value: string;
  label: string;
}

type SelectProps = FieldShell & Omit<SelectHTMLAttributes<HTMLSelectElement>, 'onChange' | 'value'> & {
  value: string; onChange(value: string): void; options: Option[]; placeholder?: string;
};

export function SelectField({ label, help, error, required, hideLabel, value, onChange, options, placeholder, ...rest }: SelectProps) {
  const ids = useFieldIds(help, error);
  return (
    <FieldFrame shell={{ label, help, error, required, hideLabel }} ids={ids}>
      <select
        id={ids.id} className="select" value={value} required={required}
        aria-invalid={error ? true : undefined} aria-describedby={ids.describedBy}
        onChange={(event) => onChange(event.target.value)} {...rest}
      >
        {placeholder !== undefined ? <option value="">{placeholder}</option> : null}
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </FieldFrame>
  );
}

export function CheckField({ label, help, error, checked, onChange, disabled }: { label: string; help?: string; error?: string | null; checked: boolean; onChange(value: boolean): void; disabled?: boolean }) {
  const ids = useFieldIds(help, error);
  return (
    <div className="field">
      <div className="check">
        <input id={ids.id} type="checkbox" checked={checked} disabled={disabled} aria-describedby={ids.describedBy} aria-invalid={error ? true : undefined} onChange={(event) => onChange(event.target.checked)} />
        <label htmlFor={ids.id}>{label}</label>
      </div>
      {help ? <p className="help" id={ids.helpId}>{help}</p> : null}
      {error ? <p className="err" id={ids.errorId}><span aria-hidden="true">⚠ </span>{error}</p> : null}
    </div>
  );
}

export interface Column<T> {
  key: string;
  header: string;
  render(row: T): ReactNode;
  numeric?: boolean;
}

export function DataTable<T>({ caption, columns, rows, rowKey, empty, attention }: {
  caption: string; columns: Column<T>[]; rows: T[]; rowKey(row: T): string; empty?: string; attention?(row: T): boolean;
}) {
  if (rows.length === 0) return <div className="card empty">{empty ?? 'Nothing to show.'}</div>;
  return (
    <div className="tablewrap" role="region" aria-label={caption} tabIndex={0}>
      <table className="data">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>{columns.map((column) => <th key={column.key} scope="col" className={column.numeric ? 'num' : undefined}>{column.header}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={rowKey(row)} className={attention?.(row) ? 'attention' : undefined}>
              {columns.map((column) => <td key={column.key} className={column.numeric ? 'num' : undefined}>{column.render(row)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Dialog({ open, title, onClose, children, footer, wide }: { open: boolean; title: string; onClose(): void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (open && !node.open) node.showModal();
    if (!open && node.open) node.close();
  }, [open]);
  return (
    <dialog
      ref={ref} className={`dialog${wide ? ' wide' : ''}`} aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      {open ? (
        <>
          <div className="dialog-head"><h2 id={titleId}>{title}</h2></div>
          <div className="dialog-body stack-s">{children}</div>
          {footer ? <div className="dialog-foot">{footer}</div> : null}
        </>
      ) : null}
    </dialog>
  );
}

export function ConfirmDialog({ open, title, children, confirmLabel, danger, busy, error, onConfirm, onClose }: {
  open: boolean; title: string; children: ReactNode; confirmLabel: string; danger?: boolean; busy?: boolean; error?: unknown; onConfirm(): void; onClose(): void;
}) {
  return (
    <Dialog
      open={open} title={title} onClose={onClose}
      footer={<>
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant={danger ? 'danger' : 'primary'} busy={busy} onClick={onConfirm}>{confirmLabel}</Button>
      </>}
    >
      {children}
      <ErrorNote error={error} />
    </Dialog>
  );
}

/** Loading and failure handling for one query, so pages only describe the success case. */
export function QueryState<T>({ query, children }: { query: UseQueryResult<T>; children(data: T): ReactNode }) {
  if (query.isPending) return <div className="card"><Spinner /> Loading…</div>;
  if (query.isError) {
    const gone = query.error instanceof ApiError && query.error.status === 404;
    return (
      <Banner tone="danger">
        <p>{describeError(query.error)}</p>
        {gone ? null : <p><button type="button" className="link" onClick={() => void query.refetch()}>Try again</button></p>}
      </Banner>
    );
  }
  return <>{children(query.data)}</>;
}

/** Runs one command at a time and keeps its outcome, so a double click cannot send twice. */
export function useAction<A extends unknown[], R>(fn: (...args: A) => Promise<R>): {
  run(...args: A): Promise<R | undefined>; busy: boolean; error: unknown; reset(): void;
} {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const running = useRef(false);
  const latest = useRef(fn);
  latest.current = fn;
  const run = useCallback(async (...args: A) => {
    if (running.current) return undefined;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      return await latest.current(...args);
    } catch (caught) {
      setError(caught);
      return undefined;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, []);
  const reset = useCallback(() => setError(null), []);
  return { run, busy, error, reset };
}

export function Tick({ ok, label }: { ok: boolean; label: string }) {
  return (
    <li>
      <span className={`tick ${ok ? 'yes' : 'no'}`}>{ok ? '✓ Done' : '✗ To do'}</span>
      <span>{label}</span>
    </li>
  );
}

const STATE_TONE: Record<string, Tone> = {
  submitted: 'info', approved: 'info', in_progress: 'warning', completed: 'success', rejected: 'danger',
  cancelled: 'neutral', cancellation_review: 'warning', draft: 'neutral',
  pending: 'warning', pending_review: 'warning', active: 'success', verified: 'success', disabled: 'neutral',
  failed: 'danger', needs_review: 'danger', linked: 'success', queued: 'info', sending: 'info', sent_unconfirmed: 'warning',
  done: 'success', blocked: 'danger', exception: 'warning', not_applicable: 'neutral', setup: 'warning', suspended: 'danger',
  open: 'warning', resolved: 'success', sent: 'info', expired: 'neutral', revoked: 'neutral', accepted: 'success',
};

export function StateBadge({ state, label }: { state: string; label?: string }) {
  const text = label ?? state.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  return <Badge tone={STATE_TONE[state] ?? 'neutral'}>{text}</Badge>;
}
