// Sign-in with a code emailed to your work address. Only addresses on a domain IC Technology
// has set up for a client company (or IC Technology's own) can sign in.
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, api } from '../lib/api.ts';
import { describeError } from '../lib/format.ts';
import { useSession, type SessionAnswer } from '../lib/session.tsx';
import { Banner, Button, TextField, useAction } from '../ui/index.tsx';

function Frame({ title, children }: { title: string; children: ReactNode }) {
  useEffect(() => {
    document.title = `${title} · IC Technology client portal`;
  }, [title]);
  return (
    <div className="authwrap">
      <header className="authhero">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">IC</span>
          <span className="brand-text">
            <span className="brand-name"><span className="brand-ic">IC</span>Technology</span>
            <span className="brand-sub">Managed IT &amp; Microsoft 365</span>
          </span>
        </div>
        <div className="authintro">
          <p className="authtitle">Client portal</p>
          <p>Raise new starter, leaver, access change and licence requests. Each one goes straight to the IC Technology helpdesk.</p>
        </div>
        <ul className="authpoints">
          <li>Sign in with your work email. No password needed.</li>
          <li>See your company’s requests and licence counts.</li>
        </ul>
        <p className="authfoot">IC Technology client portal</p>
      </header>
      <main className="authmain grow" id="main">
        <div className="authcard card narrow stack">
          <h1>{title}</h1>
          {children}
        </div>
        <p className="muted small card narrow authnote">
          Never share your sign-in code: IC Technology will never ask for it.
        </p>
      </main>
    </div>
  );
}

const codeOnly = (value: string): string => value.replace(/\D/g, '').slice(0, 6);

export function SignIn() {
  const session = useSession();
  const [email, setEmail] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [resent, setResent] = useState(false);

  const send = useAction(async (address: string) => {
    await api.post('/auth/code', { email: address });
    setSentTo(address);
  });
  const verify = useAction(async () => {
    try {
      session.apply(await api.post<SessionAnswer>('/auth/verify', { email: sentTo, code }));
    } finally {
      setCode('');
    }
  });

  if (!sentTo) {
    const notAllowed = send.error instanceof ApiError && send.error.code === 'domain_not_allowed';
    return (
      <Frame title="Sign in">
        <form className="stack" noValidate onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void send.run(email.trim().toLowerCase());
        }}>
          <TextField
            label="Work email address" type="email" value={email} onChange={setEmail} autoComplete="username" inputMode="email"
            required autoFocus maxLength={254} help="We will email you a 6-digit code."
            error={notAllowed ? describeError(send.error) : null}
          />
          {send.error && !notAllowed ? <Banner tone="danger"><p>{describeError(send.error)}</p></Banner> : null}
          <Button type="submit" variant="primary" busy={send.busy} disabled={!/^\S+@\S+\.\S+$/.test(email.trim())}>Email me a sign-in code</Button>
        </form>
      </Frame>
    );
  }

  return (
    <Frame title="Check your email">
      <p>We sent a 6-digit code to <strong>{sentTo}</strong>. It can take a minute to arrive and works for 10 minutes.</p>
      <form className="stack" noValidate onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void verify.run();
      }}>
        <TextField label="Email code" value={code} onChange={(value) => setCode(codeOnly(value))} inputMode="numeric" autoComplete="one-time-code" className="code" maxLength={6} required autoFocus />
        {verify.error ? <Banner tone="danger"><p>{describeError(verify.error)}</p></Banner> : null}
        {resent && !send.error ? <Banner tone="info" live><p>A new code is on its way. Only the newest code works.</p></Banner> : null}
        {send.error ? <Banner tone="danger"><p>{describeError(send.error)}</p></Banner> : null}
        <div className="row">
          <Button type="submit" variant="primary" busy={verify.busy} disabled={code.length !== 6}>Sign in</Button>
          <Button variant="quiet" busy={send.busy} onClick={() => {
            setResent(true);
            void send.run(sentTo);
          }}>Send a new code</Button>
          <Button variant="quiet" onClick={() => {
            setSentTo(null);
            setResent(false);
            verify.reset();
            send.reset();
          }}>Use a different address</Button>
        </div>
      </form>
    </Frame>
  );
}
