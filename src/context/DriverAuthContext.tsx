import React, { createContext, useContext, useState, useEffect, useRef, ReactNode } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { DriverProfile, PendingFranchiseLink, VerifiedOperatorData } from '../types';
import { setAuthToken, setOnUnauthorized, driverApi, mapAuthResponseToDriverProfile } from '../services/api';
import {
  persistDriverSession,
  clearDriverSession,
  restoreDriverSession,
} from '../services/secureStorage';
import { nextLoginGuide } from '../utils/loginGuide';

interface DriverAuthContextType {
  driver: DriverProfile | null;
  isAuthenticated: boolean;
  /** True while a persisted session is still being restored on app start — callers should hold
   * off rendering the logged-out (onboarding/auth) screens until this settles, otherwise a
   * returning driver flashes through the login flow every time the app cold-starts. */
  isRestoring: boolean;
  verifiedFranchise: VerifiedOperatorData | null;
  login: (driverData: DriverProfile, token?: string | null) => void;
  logout: () => void;
  updateProfile: (fields: Partial<DriverProfile>) => void;
  /** Silently refetches the driver's own profile (license/TODA zone/tricycle assignment etc. —
   * anything an admin/TMO action could change server-side) and replaces `driver` with the fresh
   * result. No loading flag: callers use this to update an already-visible screen, not to gate a
   * spinner. Ride-derived stats (rating/completed rides/earnings) are unaffected by this — those
   * already come from DriverShiftContext's own continuously-polled historyList, not from here. */
  refreshProfile: () => Promise<void>;
  verifyFranchiseEligibility: (franchiseNumber: string) => Promise<VerifiedOperatorData>;
  setDriver: React.Dispatch<React.SetStateAction<DriverProfile | null>>;
  /** Set during registration when the selected person already has an account: the login screen
   * adds this franchise's tricycle to the account right after signing in. */
  pendingLink: PendingFranchiseLink | null;
  setPendingLink: (link: PendingFranchiseLink | null) => void;
  /** True right after a sign-in to an account with 2+ tricycles — Login → Select → Home. */
  needsTricycleSelection: boolean;
  finishTricycleSelection: () => void;
}

const DriverAuthContext = createContext<DriverAuthContextType | null>(null);

export function DriverAuthProvider({ children }: { children: ReactNode }) {
  const [driver, setDriver] = useState<DriverProfile | null>(null);

  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [isRestoring, setIsRestoring] = useState<boolean>(true);
  const [verifiedFranchise, setVerifiedFranchise] = useState<VerifiedOperatorData | null>(null);
  const [pendingLink, setPendingLink] = useState<PendingFranchiseLink | null>(null);
  const [needsTricycleSelection, setNeedsTricycleSelection] = useState<boolean>(false);
  // Mirrors the token currently held by api.ts's module-level authToken (which has no getter) so
  // updateProfile — called from screens with no token of its own — can still keep the persisted
  // session's cached profile in sync without re-threading the token through every call site.
  const tokenRef = useRef<string | null>(null);

  const persistSession = async (driverData: DriverProfile, token: string | null = null) => {
    try {
      await persistDriverSession(driverData, token);
    } catch {
      // Persistence is a convenience (staying logged in across a restart) — a failed write just
      // means this session won't survive one, not something to surface to the driver.
    }
  };

  const login = (driverData: DriverProfile, token: string | null = null) => {
    nextLoginGuide();
    setDriver(driverData);
    // A fresh sign-in (not a restored session) asks which tricycle to drive when there are 2+.
    setNeedsTricycleSelection((driverData.tricycles?.length ?? 0) > 1);
    setIsAuthenticated(true);
    if (token) {
      tokenRef.current = token;
      setAuthToken(token);
      persistSession(driverData, token);
    }
  };

  const isLoggingOutRef = useRef<boolean>(false);

  const logout = () => {
    if (isLoggingOutRef.current) return;
    isLoggingOutRef.current = true;

    const prevToken = tokenRef.current;
    setDriver(null);
    setNeedsTricycleSelection(false);
    setPendingLink(null);
    setIsAuthenticated(false);
    tokenRef.current = null;
    setAuthToken(null);
    clearDriverSession().catch(() => {});
    AsyncStorage.setItem('@trivora_is_online', 'false').catch(() => {});
    AsyncStorage.removeItem('@trivora_bg_last_sent_at').catch(() => {});
    AsyncStorage.removeItem('@trivora_gps_transmitter').catch(() => {});

    if (prevToken) {
      driverApi
        .logout()
        .catch(() => {})
        .finally(() => {
          isLoggingOutRef.current = false;
        });
    } else {
      isLoggingOutRef.current = false;
    }
  };

  useEffect(() => {
    setOnUnauthorized(() => {
      logout();
    });
    return () => {
      setOnUnauthorized(null);
    };
  }, []);

  const updateProfile = (fields: Partial<DriverProfile>) => {
    setDriver((prev) => {
      const next = prev ? { ...prev, ...fields } : null;
      if (next) persistSession(next, null).catch(() => {});
      return next;
    });
  };

  const refreshProfile = async () => {
    if (!isAuthenticated) return;
    try {
      const res: any = await driverApi.me();
      setDriver((prev) => {
        const fresh = mapAuthResponseToDriverProfile(res, prev?.email);
        persistSession(fresh, null).catch(() => {});
        return fresh;
      });
    } catch {
      // Background refresh — a transient failure just leaves the screen showing what it had.
    }
  };

  // Restores a session left behind by a previous run (app relaunch after being killed by the OS
  // while backgrounded, or a web tab reloaded after being reclaimed) — simply minimizing the app
  // or switching away from it does NOT tear down this in-memory state on its own, so this only
  // matters for that harder cold-start case, not routine backgrounding. Once `driver` is set here,
  // DriverShiftContext's own existing "restore an in-progress ride" effect (keyed on driver?.id)
  // takes over resuming any active booking — nothing extra needed for that here.
  useEffect(() => {
    (async () => {
      try {
        const { token, driver: cachedDriver } = await restoreDriverSession();
        if (!token) return;

        tokenRef.current = token;
        setAuthToken(token);
        try {
          const res: any = await driverApi.me();
          const freshDriver = mapAuthResponseToDriverProfile(res, cachedDriver?.email);
          setDriver(freshDriver);
          setIsAuthenticated(true);
          persistSession(freshDriver, null);
        } catch (err: any) {
          if (err?.status === 401) {
            // Token actually revoked/expired server-side — the only case where restoring a
            // session should fall back to logged-out instead of trusting the cached copy.
            tokenRef.current = null;
            setAuthToken(null);
            await clearDriverSession();
          } else {
            // Backend unreachable or a transient error — trust the cached profile rather than
            // forcing the driver to log in again over a connectivity hiccup.
            setDriver(cachedDriver);
            setIsAuthenticated(true);
          }
        }
      } catch (err: any) {
        // Migration failure or corrupt/unreadable storage — proceed logged-out safely
        if (__DEV__) {
          console.warn('[auth] Driver session restore error:', err?.message || 'Restore error');
        }
        tokenRef.current = null;
        setAuthToken(null);
        await clearDriverSession().catch(() => {});
      } finally {
        setIsRestoring(false);
      }
    })();
  }, []);

  const verifyFranchiseEligibility = async (
    franchiseNumber: string
  ): Promise<VerifiedOperatorData> => {
    let res: any;
    try {
      res = await driverApi.verifyEligibility(franchiseNumber);
    } catch (err: any) {
      if (err?.status !== undefined) {
        // The backend was reached and rejected the request outright (franchise not found,
        // already registered, validation) — surface its verdict instead of faking a pass.
        throw err;
      }
      // The backend could not be reached. Verification has NO local/demo data source: the
      // franchise, owner and driver must come from the municipal database, so a connectivity
      // failure is reported honestly rather than rendered as sample person information.
      throw new Error(
        'Could not reach the registration server. Please check your connection and try again.'
      );
    }

    if (res && res.success && res.eligible) {
      // Everything the next screen shows (people list, franchise, unit) is already the
      // backend's authoritative response — carried as-is, with no client-side date handling.
      const verified: VerifiedOperatorData = { ...res };
      setVerifiedFranchise(verified);
      return verified;
    }

    // The backend responded successfully but says this record isn't eligible — a real
    // rejection, not something to silently paper over.
    throw new Error(res?.message || 'No active MTOP municipal franchise found for this record.');
  };

  return (
    <DriverAuthContext.Provider
      value={{
        driver,
        isAuthenticated,
        isRestoring,
        verifiedFranchise,
        login,
        logout,
        updateProfile,
        refreshProfile,
        verifyFranchiseEligibility,
        setDriver,
        pendingLink,
        setPendingLink,
        needsTricycleSelection,
        finishTricycleSelection: () => setNeedsTricycleSelection(false),
      }}
    >
      {children}
    </DriverAuthContext.Provider>
  );
}

export function useDriverAuth(): DriverAuthContextType {
  const context = useContext(DriverAuthContext);
  if (!context) {
    throw new Error('useDriverAuth must be used within a DriverAuthProvider');
  }
  return context;
}
