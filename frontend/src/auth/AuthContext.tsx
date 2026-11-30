import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { apiClient, authEvents } from '../api/client';

export interface User {
  id: string;
  email: string;
  name?: string;
  role?: string;
  created_at?: string;
}

export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated';

export interface AuthContextValue {
  user: User | null;
  status: AuthStatus;
  login: (email: string, password: string) => Promise<void>;
  register?: (name: string, email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export interface AuthProviderProps {
  children: React.ReactNode;
  showLoadingScreen?: boolean;
}

export const AuthLoadingScreen: React.FC = () => {
  return (
    <div
      data-testid="auth-loading"
      className="auth-loading-screen"
      role="status"
      aria-live="polite"
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '100vh',
        backgroundColor: 'var(--bg-app, #f6f7f9)',
        color: 'var(--text-main, #111827)',
        gap: '14px',
        fontFamily: 'var(--font-sans, sans-serif)',
      }}
    >
      <div
        className="loading-spinner"
        aria-hidden="true"
        style={{
          width: '28px',
          height: '28px',
          border: '2.5px solid #e5e7eb',
          borderTopColor: '#18181b',
          borderRadius: '50%',
        }}
      />
      <p style={{ fontSize: '13px', color: 'var(--text-muted, #4b5563)' }}>Restoring session...</p>
    </div>
  );
};

export const AuthProvider: React.FC<AuthProviderProps> = ({
  children,
  showLoadingScreen = true,
}) => {
  const [user, setUser] = useState<User | null>(null);
  const [status, setStatus] = useState<AuthStatus>('loading');

  // Restore session on mount
  useEffect(() => {
    let isMounted = true;

    async function restoreSession() {
      try {
        const response = await apiClient.get<Record<string, unknown>>('/api/me');
        if (!isMounted) return;

        const responseObj = response as {
          data?: { user?: User } | User;
          user?: User;
          id?: string;
          email?: string;
        };

        const userData =
          (responseObj.data && 'user' in responseObj.data
            ? responseObj.data.user
            : responseObj.data) ||
          responseObj.user ||
          (responseObj.id ? (responseObj as unknown as User) : null);

        if (userData && (userData as User).id) {
          setUser(userData as User);
          setStatus('authenticated');
          const token = responseObj.data && typeof responseObj.data === 'object' && 'token' in responseObj.data
            ? (responseObj.data as { token?: string }).token
            : undefined;
          if (token && typeof localStorage !== 'undefined') {
            localStorage.setItem('token', token);
          }
        } else {
          setUser(null);
          setStatus('unauthenticated');
        }
      } catch {
        if (!isMounted) return;
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem('token');
        }
        setUser(null);
        setStatus('unauthenticated');
      }
    }

    restoreSession();

    return () => {
      isMounted = false;
    };
  }, []);

  // Listen for unauthorized events to reset state to unauthenticated
  useEffect(() => {
    const unsubscribe = authEvents.subscribe(() => {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('token');
      }
      setUser(null);
      setStatus('unauthenticated');
    });

    return () => {
      unsubscribe();
    };
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const response = await apiClient.post<Record<string, unknown>>('/api/auth/login', {
      email,
      password,
    });
    const responseObj = response as {
      data?: { user?: User } | User;
      user?: User;
      id?: string;
    };
    const userData =
      (responseObj.data && 'user' in responseObj.data ? responseObj.data.user : responseObj.data) ||
      responseObj.user ||
      (responseObj.id ? (responseObj as unknown as User) : null);

    const token = responseObj.data && typeof responseObj.data === 'object' && 'token' in responseObj.data
      ? (responseObj.data as { token?: string }).token
      : undefined;
    if (token && typeof localStorage !== 'undefined') {
      localStorage.setItem('token', token);
    }

    setUser((userData as User) || null);
    setStatus('authenticated');
  }, []);

  const register = useCallback(async (name: string, email: string, password: string) => {
    const response = await apiClient.post<Record<string, unknown>>('/api/auth/register', {
      name,
      email,
      password,
    });
    const responseObj = response as {
      data?: { user?: User } | User;
      user?: User;
      id?: string;
    };
    const userData =
      (responseObj.data && 'user' in responseObj.data ? responseObj.data.user : responseObj.data) ||
      responseObj.user ||
      (responseObj.id ? (responseObj as unknown as User) : null);

    const token = responseObj.data && typeof responseObj.data === 'object' && 'token' in responseObj.data
      ? (responseObj.data as { token?: string }).token
      : undefined;
    if (token && typeof localStorage !== 'undefined') {
      localStorage.setItem('token', token);
    }

    setUser((userData as User) || null);
    setStatus('authenticated');
  }, []);

  const logout = useCallback(async () => {
    try {
      await apiClient.post('/api/auth/logout');
    } finally {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('token');
      }
      setUser(null);
      setStatus('unauthenticated');
    }
  }, []);

  const contextValue: AuthContextValue = {
    user,
    status,
    login,
    register,
    logout,
  };

  return (
    <AuthContext.Provider value={contextValue}>
      {status === 'loading' && showLoadingScreen ? <AuthLoadingScreen /> : children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
