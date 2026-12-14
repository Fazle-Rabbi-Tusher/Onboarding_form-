// Who is signed in, which company this tab is working in, and what happens when either
// changes somewhere else. The server decides all of it; this only mirrors the answer.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, api, setApiHooks, setCsrf, setTabContext } from './api.ts';

export type Stage =
  | 'loading' | 'error' | 'none' | 'code' | 'challenge' | 'enrol' | 'pending_review' | 'frozen'
  | 'invite_required' | 'no_access' | 'active';

export interface Company {
  id: string;
  name: string;
  state: string;
  timeZone: string;
  ticketMode: string;
  brandPrimary: string | null;
  brandLogoText: string | null;
  urgentAckMinutes: number;
  attachmentsEnabled: boolean;
  emergencyProcedure: string | null;
}

export interface Me {
  userId: string;
  email: string;
  displayName: string;
  isOperator: boolean;
  controlPermissions: string[];
  roles: string[];
  permissions: string[];
  company: Company | null;
  context: { companyId: string; kind: 'member' | 'control' | 'support'; version: number; available: boolean } | null;
  contextVersion: number;
  session: { signedInAt: string; idleExpiresAt: string; absoluteExpiresAt: string; stepUpAt: string | null; serverTime: string };
}

export interface ContextOption {
  companyId: string;
  name: string;
  roles?: string[];
  expiresAt?: string;
  grantId?: string;
}

export interface Contexts {
  member: ContextOption[];
  support: ContextOption[];
  controlWorkspace: boolean;
  current: { companyId: string; kind: string } | null;
  suggestedCompanyId: string | null;
}

interface AuthAnswer {
  next: Stage;
  csrf: string | null;
}

interface SessionValue {
  stage: Stage;
  me: Me | null;
  contexts: Contexts | null;
  /** This tab no longer matches the session (company switched or access changed elsewhere). */
  stale: boolean;
  /** Seconds until the idle limit, once it is close; otherwise null. */
  idleWarning: number | null;
  can(permission: string): boolean;
  canControl(permission: string): boolean;
  applyAuth(answer: AuthAnswer): Promise<void>;
  selectCompany(companyId: string | null, kind?: 'member' | 'control' | 'support'): Promise<void>;
  refresh(): Promise<void>;
  stayActive(): Promise<void>;
  signOut(): Promise<void>;
  reloadTab(): void;
}

const SessionContext = createContext<SessionValue | null>(null);
const CHANNEL = 'ict-portal-session';
const IDLE_MS = 15 * 60_000;
const WARN_MS = 2 * 60_000;

export function SessionProvider({ children, stepUp }: { children: ReactNode; stepUp: () => Promise<boolean> }) {
  const queryClient = useQueryClient();
  const [stage, setStage] = useState<Stage>('loading');
  const [me, setMe] = useState<Me | null>(null);
  const [contexts, setContexts] = useState<Contexts | null>(null);
  const [stale, setStale] = useState(false);
  const [idleWarning, setIdleWarning] = useState<number | null>(null);
  const lastActivity = useRef(Date.now());
  const channel = useRef<BroadcastChannel | null>(null);

  const forget = useCallback(() => {
    setCsrf(null);
    setTabContext({ companyId: null, version: null });
    setMe(null);
    setContexts(null);
    setIdleWarning(null);
    queryClient.clear();
  }, [queryClient]);

  const loadIdentity = useCallback(async () => {
    const [mine, options] = await Promise.all([api.get<Me>('/me'), api.get<Contexts>('/contexts')]);
    setTabContext({ companyId: mine.context?.companyId ?? null, version: mine.contextVersion });
    setMe(mine);
    setContexts(options);
    lastActivity.current = Date.now();
  }, []);

  const applyAuth = useCallback(async (answer: AuthAnswer) => {
    setCsrf(answer.csrf);
    if (answer.next === 'active') {
      await loadIdentity();
      setStale(false);
    }
    setStage(answer.next);
  }, [loadIdentity]);

  const refresh = useCallback(async () => {
    try {
      const answer = await api.get<AuthAnswer>('/session', { quiet: true });
      if (answer.next !== 'active') forget();
      await applyAuth(answer);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        forget();
        setStage('none');
      } else {
        setStage((current) => (current === 'loading' ? 'error' : current));
      }
    }
  }, [applyAuth, forget]);

  const signedOut = useCallback(() => {
    forget();
    setStale(false);
    setStage('none');
  }, [forget]);

  useEffect(() => {
    setApiHooks({ onSignedOut: signedOut, onStaleContext: () => setStale(true), requestStepUp: stepUp });
  }, [signedOut, stepUp]);

  useEffect(() => {
    void refresh();
    if (typeof BroadcastChannel === 'undefined') return undefined;
    const bus = new BroadcastChannel(CHANNEL);
    channel.current = bus;
    // The message carries no data: it only says that something changed. The server remains
    // the authority and refuses a stale tab whether or not this message arrives.
    bus.onmessage = (event: MessageEvent<unknown>) => {
      if (event.data === 'signed-out') signedOut();
      if (event.data === 'context-changed') setStale(true);
      if (event.data === 'signed-in') void refresh();
    };
    return () => {
      bus.close();
      channel.current = null;
    };
    // Runs once: the handlers above are stable for the life of the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Idle warning. The server enforces the limit; this only lets the person see it coming.
  useEffect(() => {
    if (stage !== 'active') return undefined;
    const mark = (): void => {
      lastActivity.current = Date.now();
    };
    const timer = window.setInterval(() => {
      const left = IDLE_MS - (Date.now() - lastActivity.current);
      if (left <= 0) {
        void refresh();
        setIdleWarning(null);
      } else {
        setIdleWarning(left <= WARN_MS ? Math.ceil(left / 1000) : null);
      }
    }, 5_000);
    window.addEventListener('portal:api-call', mark);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('portal:api-call', mark);
    };
  }, [stage, refresh]);

  const selectCompany = useCallback(async (companyId: string | null, kind: 'member' | 'control' | 'support' = 'member') => {
    const answer = await api.post<{ csrf: string }>('/context/select', { companyId, kind });
    setCsrf(answer.csrf);
    queryClient.clear();
    await loadIdentity();
    setStale(false);
    channel.current?.postMessage('context-changed');
  }, [loadIdentity, queryClient]);

  const stayActive = useCallback(async () => {
    await loadIdentity();
    setIdleWarning(null);
  }, [loadIdentity]);

  const signOut = useCallback(async () => {
    try {
      await api.post('/auth/logout', {}, { quiet: true });
    } catch {
      // Signing out locally still happens; the server session expires on its own.
    }
    channel.current?.postMessage('signed-out');
    signedOut();
  }, [signedOut]);

  const reloadTab = useCallback(() => {
    window.location.assign('/');
  }, []);

  const value = useMemo<SessionValue>(() => ({
    stage, me, contexts, stale, idleWarning,
    can: (permission) => me?.permissions.includes(permission) ?? false,
    canControl: (permission) => me?.controlPermissions.includes(permission) ?? false,
    applyAuth: async (answer) => {
      await applyAuth(answer);
      if (answer.next === 'active') channel.current?.postMessage('signed-in');
    },
    selectCompany, refresh, stayActive, signOut, reloadTab,
  }), [stage, me, contexts, stale, idleWarning, applyAuth, selectCompany, refresh, stayActive, signOut, reloadTab]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionProvider');
  return value;
}
