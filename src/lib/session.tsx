// Who is signed in. The server decides; this only mirrors its answer.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, setCsrf, setSignedOutHook } from './api.ts';

export interface Me {
  email: string;
  staff: boolean;
  company: { id: string; name: string; logoVersion: string | null } | null;
}

export interface SessionAnswer {
  signedIn: boolean;
  csrf: string | null;
  me: Me | null;
}

type Stage = 'loading' | 'error' | 'signed-out' | 'signed-in';

interface SessionValue {
  stage: Stage;
  me: Me | null;
  apply(answer: SessionAnswer): void;
  refresh(): Promise<void>;
  signOut(): Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [stage, setStage] = useState<Stage>('loading');
  const [me, setMe] = useState<Me | null>(null);

  const apply = useCallback((answer: SessionAnswer) => {
    setCsrf(answer.csrf);
    if (answer.signedIn && answer.me) {
      setMe(answer.me);
      setStage('signed-in');
    } else {
      setMe(null);
      queryClient.clear();
      setStage('signed-out');
    }
  }, [queryClient]);

  const refresh = useCallback(async () => {
    try {
      apply(await api.get<SessionAnswer>('/session', { quiet: true }));
    } catch {
      setStage((current) => (current === 'loading' ? 'error' : current));
    }
  }, [apply]);

  useEffect(() => {
    setSignedOutHook(() => apply({ signedIn: false, csrf: null, me: null }));
    void refresh();
  }, [apply, refresh]);

  const signOut = useCallback(async () => {
    try {
      await api.post('/auth/logout', {}, { quiet: true });
    } catch {
      // Signing out here still happens; the server session expires on its own.
    }
    apply({ signedIn: false, csrf: null, me: null });
  }, [apply]);

  const value = useMemo<SessionValue>(() => ({ stage, me, apply, refresh, signOut }), [stage, me, apply, refresh, signOut]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionProvider');
  return value;
}
