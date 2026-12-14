import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, type SessionInfo, type User } from './api';

interface SessionState {
  loading: boolean;
  user: User | null;
  pendingMfa: boolean;
  refresh: () => Promise<void>;
  setUser: (user: User | null) => void;
  logout: () => Promise<void>;
}

const SessionContext = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [info, setInfo] = useState<SessionInfo>({ user: null, pendingMfa: false });

  const refresh = useCallback(async () => {
    try {
      setInfo(await api<SessionInfo>('/api/auth/session'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const setUser = useCallback((user: User | null) => setInfo({ user, pendingMfa: false }), []);

  const logout = useCallback(async () => {
    await api('/api/auth/logout', {});
    setInfo({ user: null, pendingMfa: false });
  }, []);

  return (
    <SessionContext.Provider
      value={{
        loading,
        user: info.user,
        pendingMfa: info.pendingMfa,
        refresh,
        setUser,
        logout,
      }}
    >
      {children}
    </SessionContext.Provider>
  );
}

export function useSession(): SessionState {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession outside SessionProvider');
  return ctx;
}
