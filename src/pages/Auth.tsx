// Sign-in: an emailed code first, then an authenticator code. The wording is the same
// whether or not an address is known, so the screens cannot be used to find out who has
// an account.
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, api } from '../lib/api.ts';
import { describeError } from '../lib/format.ts';
import { useSession, type Stage } from '../lib/session.tsx';
import { Banner, Button, Spinner, TextField, useAction } from '../ui/index.tsx';
import { clearInvitation, pendingInvitation, setInvitation } from '../app/invite.ts';

interface Answer {
  next: Stage;
  csrf: string | null;
  accepted?: boolean;
}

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
          <p>Raise and follow new starter, leaver, access and licence requests. Every request is checked and actioned by IC Technology.</p>
        </div>
        <ul className="authpoints">
          <li>Requests are approved before anything changes.</li>
          <li>Each step is confirmed here as it is done.</li>
        </ul>
        <p className="authfoot">IC Technology client portal</p>
      </header>
      <main className="authmain grow" id="main">
        <div className="authcard card narrow stack">
          <h1>{title}</h1>
          {children}
        </div>
        <p className="muted small card narrow authnote">
          Invite-only. Activity is recorded. Never share your codes: IC Technology will never ask for them.
        </p>
      </main>
    </div>
  );
}

function codeOnly(value: string): string {
  return value.replace(/\D/g, '').slice(0, 6);
}

function EmailStep({ onSent }: { onSent(email: string): void }) {
  const session = useSession();
  const [email, setEmail] = useState('');
  const action = useAction(async () => {
    const answer = await api.post<Answer>('/auth/code', { email: email.trim() });
    onSent(email.trim());
    await session.applyAuth(answer);
  });
  return (
    <Frame title="Sign in">
      {pendingInvitation() ? <Banner tone="info"><p>Sign in with the email address your invitation was sent to. You will be asked to accept the invitation next.</p></Banner> : null}
      <form className="stack" noValidate onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void action.run();
      }}>
        <TextField
          label="Work email address" type="email" value={email} onChange={setEmail} autoComplete="username" inputMode="email"
          required autoFocus maxLength={254} help="Use the address your company registered for this portal."
        />
        {action.error ? <Banner tone="danger"><p>{describeError(action.error)}</p></Banner> : null}
        <Button type="submit" variant="primary" busy={action.busy} disabled={!/^\S+@\S+\.\S+$/.test(email.trim())}>Email me a sign-in code</Button>
      </form>
    </Frame>
  );
}

function CodeStep({ email, onRestart }: { email: string | null; onRestart(): void }) {
  const session = useSession();
  const [code, setCode] = useState('');
  const [resent, setResent] = useState(false);
  const verify = useAction(async () => {
    try {
      await session.applyAuth(await api.post<Answer>('/auth/verify', { code }));
    } finally {
      setCode('');
    }
  });
  const resend = useAction(async () => {
    if (!email) return;
    await session.applyAuth(await api.post<Answer>('/auth/code', { email }));
    setResent(true);
  });
  return (
    <Frame title="Check your email">
      <p>If that address is registered, a 6-digit code is on its way. It can take a minute and expires after 10 minutes.</p>
      <form className="stack" noValidate onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void verify.run();
      }}>
        <TextField label="Email code" value={code} onChange={(value) => setCode(codeOnly(value))} inputMode="numeric" autoComplete="one-time-code" className="code" maxLength={6} required autoFocus />
        {verify.error ? <Banner tone="danger"><p>{describeError(verify.error)}</p></Banner> : null}
        {resent ? <Banner tone="info" live><p>If the address is registered, a new code has been sent. Only the newest code works.</p></Banner> : null}
        {resend.error ? <Banner tone="danger"><p>{describeError(resend.error)}</p></Banner> : null}
        <div className="row">
          <Button type="submit" variant="primary" busy={verify.busy} disabled={code.length !== 6}>Continue</Button>
          {email ? <Button variant="quiet" busy={resend.busy} onClick={() => void resend.run()}>Send a new code</Button> : null}
          <Button variant="quiet" onClick={onRestart}>Use a different address</Button>
        </div>
      </form>
    </Frame>
  );
}

function ChallengeStep({ onRestart }: { onRestart(): void }) {
  const session = useSession();
  const [code, setCode] = useState('');
  const verify = useAction(async () => {
    try {
      await session.applyAuth(await api.post<Answer>('/auth/factor/verify', { code }));
    } finally {
      setCode('');
    }
  });
  return (
    <Frame title="Authenticator code">
      <p>Enter the 6-digit code from the authenticator app you set up for this portal.</p>
      <form className="stack" noValidate onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void verify.run();
      }}>
        <TextField label="Authenticator code" value={code} onChange={(value) => setCode(codeOnly(value))} inputMode="numeric" autoComplete="one-time-code" className="code" maxLength={6} required autoFocus />
        {verify.error ? <Banner tone="danger"><p>{describeError(verify.error)}</p></Banner> : null}
        <div className="row">
          <Button type="submit" variant="primary" busy={verify.busy} disabled={code.length !== 6}>Sign in</Button>
          <Button variant="quiet" onClick={onRestart}>Cancel</Button>
        </div>
      </form>
      <p className="muted small">Lost your authenticator? Ask your company administrator or IC Technology to start a recovery. Recovery is verified by phone or in person and cannot be done by email.</p>
    </Frame>
  );
}

interface Enrolment {
  secret: string;
  uri: string;
  qr: string | null;
}

function EnrolStep({ onRestart }: { onRestart(): void }) {
  const session = useSession();
  const [enrolment, setEnrolment] = useState<Enrolment | null>(null);
  const [code, setCode] = useState('');
  const begin = useAction(async () => {
    setEnrolment(await api.post<Enrolment>('/auth/factor/enrol', {}));
  });
  const verify = useAction(async () => {
    try {
      await session.applyAuth(await api.post<Answer>('/auth/factor/verify', { code }));
    } finally {
      setCode('');
    }
  });
  const qrSource = enrolment?.qr && enrolment.qr.startsWith('data:image/svg+xml') ? enrolment.qr : null;
  return (
    <Frame title="Set up your authenticator">
      {!enrolment ? (
        <div className="stack">
          <p>This portal needs an authenticator app (such as Microsoft Authenticator or Google Authenticator) as a second step at every sign-in.</p>
          <p>Have your phone ready. The setup key is shown once.</p>
          {begin.error ? <Banner tone="danger"><p>{describeError(begin.error)}</p></Banner> : null}
          <div className="row">
            <Button variant="primary" busy={begin.busy} onClick={() => void begin.run()}>Start setup</Button>
            <Button variant="quiet" onClick={onRestart}>Cancel</Button>
          </div>
        </div>
      ) : (
        <form className="stack" noValidate onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void verify.run();
        }}>
          <ol>
            <li>Open your authenticator app and add an account.</li>
            <li>Scan the code below, or type the setup key.</li>
            <li>Enter the 6-digit code the app shows.</li>
          </ol>
          {qrSource ? <img className="qr" src={qrSource} alt="QR code for your authenticator app. If you cannot scan it, type the setup key shown below instead." /> : null}
          <div>
            <p className="label"><strong>Setup key</strong></p>
            <p className="secret" data-testid="totp-secret">{enrolment.secret}</p>
          </div>
          <TextField label="Authenticator code" value={code} onChange={(value) => setCode(codeOnly(value))} inputMode="numeric" autoComplete="one-time-code" className="code" maxLength={6} required />
          {verify.error ? <Banner tone="danger"><p>{describeError(verify.error)}</p></Banner> : null}
          <div className="row">
            <Button type="submit" variant="primary" busy={verify.busy} disabled={code.length !== 6}>Finish setup</Button>
          </div>
        </form>
      )}
    </Frame>
  );
}

function InvitationStep({ onRestart }: { onRestart(): void }) {
  const session = useSession();
  const [pasted, setPasted] = useState('');
  const [known, setKnown] = useState(pendingInvitation() !== null);
  const accept = useAction(async () => {
    const token = pendingInvitation();
    if (!token) return;
    try {
      const answer = await api.post<Answer>('/auth/invitation', { token });
      clearInvitation();
      await session.applyAuth(answer);
    } catch (error) {
      if (error instanceof ApiError && error.status !== 429 && error.status !== 0) {
        clearInvitation();
        setKnown(false);
      }
      throw error;
    }
  });
  return (
    <Frame title="Accept your invitation">
      {known ? (
        <div className="stack">
          <p>You have been invited to this portal. Accepting links this email address to your company. Opening the link alone did not accept it.</p>
          {accept.error ? <Banner tone="danger"><p>This invitation could not be accepted. It may have expired, been withdrawn or already been used. Ask the person who invited you for a new one.</p></Banner> : null}
          <div className="row">
            <Button variant="primary" busy={accept.busy} onClick={() => void accept.run()}>Accept invitation</Button>
            <Button variant="quiet" onClick={onRestart}>Sign out</Button>
          </div>
        </div>
      ) : (
        <form className="stack" noValidate onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (setInvitation(pasted)) {
            setKnown(true);
            accept.reset();
          }
        }}>
          <p>This address has no access yet. If you were sent an invitation, open the link in that email on this device, or paste the link here.</p>
          {accept.error ? <Banner tone="danger"><p>This invitation could not be accepted. It may have expired, been withdrawn or already been used. Ask the person who invited you for a new one.</p></Banner> : null}
          <TextField label="Invitation link" value={pasted} onChange={setPasted} autoComplete="off" spellCheck={false} />
          <div className="row">
            <Button type="submit" variant="primary" disabled={pasted.trim().length < 32}>Continue</Button>
            <Button variant="quiet" onClick={onRestart}>Sign out</Button>
          </div>
        </form>
      )}
    </Frame>
  );
}

function Notice({ title, children, onRestart, onCheck }: { title: string; children: ReactNode; onRestart(): void; onCheck?(): void }) {
  return (
    <Frame title={title}>
      {children}
      <div className="row">
        {onCheck ? <Button variant="primary" onClick={onCheck}>Check again</Button> : null}
        <Button onClick={onRestart}>Sign out</Button>
      </div>
    </Frame>
  );
}

export function AuthFlow() {
  const session = useSession();
  const [email, setEmail] = useState<string | null>(null);
  const restart = (): void => {
    setEmail(null);
    void session.signOut();
  };

  switch (session.stage) {
    case 'loading':
      return <Frame title="Loading"><p><Spinner /> Checking your session…</p></Frame>;
    case 'error':
      return (
        <Frame title="The portal is not available">
          <Banner tone="danger"><p>The portal could not be reached. Nothing has been lost. Try again in a moment.</p></Banner>
          <Button variant="primary" onClick={() => void session.refresh()}>Try again</Button>
        </Frame>
      );
    case 'code':
      return <CodeStep email={email} onRestart={restart} />;
    case 'challenge':
      return <ChallengeStep onRestart={restart} />;
    case 'enrol':
      return <EnrolStep onRestart={restart} />;
    case 'invite_required':
      return <InvitationStep onRestart={restart} />;
    case 'pending_review':
      return (
        <Notice title="Waiting for approval" onRestart={restart} onCheck={() => void session.refresh()}>
          <p>Your authenticator is set up. Before you can sign in, someone other than you must confirm it is really yours: your company administrator or IC Technology will check with you by phone or in person.</p>
          <p>You will be able to sign in as soon as that is done. Nothing in the portal is visible until then.</p>
        </Notice>
      );
    case 'frozen':
      return (
        <Notice title="Access is on hold" onRestart={restart}>
          <p>Access for this account is on hold while a security check is completed. Contact IC Technology on the phone number you already have on file.</p>
        </Notice>
      );
    case 'no_access':
      return (
        <Notice title="No access" onRestart={restart}>
          <p>This address does not have access to the portal. If you think it should, ask your company administrator for an invitation.</p>
        </Notice>
      );
    default:
      return <EmailStep onSent={setEmail} />;
  }
}
