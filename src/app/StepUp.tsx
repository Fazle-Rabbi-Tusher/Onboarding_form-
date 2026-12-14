// Sensitive actions need an authenticator code entered in the last few minutes. When the
// server asks for one, this dialog collects it and the original action is then retried once.
import { useCallback, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, api, setCsrf } from '../lib/api.ts';
import { describeError } from '../lib/format.ts';
import { SessionProvider } from '../lib/session.tsx';
import { Banner, Button, Dialog, TextField } from '../ui/index.tsx';

export function StepUpProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const waiting = useRef<Array<(ok: boolean) => void>>([]);

  const settle = useCallback((ok: boolean) => {
    const pending = waiting.current;
    waiting.current = [];
    setOpen(false);
    setCode('');
    setError(null);
    for (const resolve of pending) resolve(ok);
  }, []);

  const request = useCallback((): Promise<boolean> => new Promise<boolean>((resolve) => {
    waiting.current.push(resolve);
    setOpen(true);
  }), []);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const answer = await api.post<{ csrf: string }>('/auth/step-up', { code });
      setCsrf(answer.csrf);
      settle(true);
    } catch (caught) {
      setCode('');
      setError(caught instanceof ApiError && caught.code === 'invalid_code'
        ? 'That code was not accepted. Wait for the next code in your authenticator app and try again.'
        : describeError(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SessionProvider stepUp={request}>
      {children}
      <Dialog open={open} title="Confirm it is you" onClose={() => settle(false)}>
        <form onSubmit={(event) => void submit(event)} className="stack-s" noValidate>
          <p>This action needs a fresh code from your authenticator app. Nothing has been changed yet.</p>
          {error ? <Banner tone="danger"><p>{error}</p></Banner> : null}
          <TextField
            label="Authenticator code" value={code} onChange={(value) => setCode(value.replace(/\D/g, '').slice(0, 6))}
            inputMode="numeric" autoComplete="one-time-code" className="code" maxLength={6} required autoFocus
            help="The 6-digit code currently shown in your authenticator app."
          />
          <div className="row row-end">
            <Button onClick={() => settle(false)} disabled={busy}>Cancel</Button>
            <Button type="submit" variant="primary" busy={busy} disabled={code.length !== 6}>Confirm</Button>
          </div>
        </form>
      </Dialog>
    </SessionProvider>
  );
}
