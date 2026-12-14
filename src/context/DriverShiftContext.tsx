import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useMemo,
  useRef,
  ReactNode,
} from 'react';
import * as Location from 'expo-location';
import { AppState, AppStateStatus, DeviceEventEmitter, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useDriverAuth } from './DriverAuthContext';
import { useToast } from '../components/Toast';
import { rideDate } from '../utils/rideDate';
import { useCurrentLocation } from '../hooks/useCurrentLocation';
import {
  driverApi,
  mapBookingRecordToIncoming,
  mapBookingRecordToHistoryItem,
  mapViolationRecordToCitation,
} from '../services/api';
import { MUNICIPAL_SPEED_LIMIT_KMH } from '../constants/todaRoutes';
import { ViolationCitation, IncomingBooking, RideHistoryItem, CodingWarning } from '../types';
import {
  LOCATION_TASK_NAME,
  LOCATION_EVENT_NAME,
  TRACKING_MODE_STORAGE_KEY,
  IS_ONLINE_STORAGE_KEY,
  ACTIVE_TRIP_STORAGE_KEY,
  SESSION_STORAGE_KEY,
  LAST_SENT_AT_STORAGE_KEY,
  GPS_TRANSMITTER_STORAGE_KEY,
  GPS_FIX_DELIVERY_INTERVAL_MS,
  GpsTransmitter,
} from '../tasks/locationTask';
import { dismissStaleBookingRequests } from '../services/pushNotifications';
import { listenOnPrivateChannel } from '../services/realtime';

const ACTIVE_RIDE_STATUSES = ['accepted', 'arrived', 'in_transit'] as const;
// Background DATA refresh cadence — pending dispatch and ride history are live server state the
// driver is waiting on, so they refresh on the project-wide 5-second standard. Read-only GETs:
// they never transmit GPS and never touch the transmission cadence below.
const PENDING_REQUEST_POLL_MS = 5000;
// While Reverb is live, changes arrive as signals, so the pending-request, history and violation
// checks only run at this pace as a safety net. A dropped socket puts them straight back on their
// 5-second cadence.
const SAFETY_POLL_MS = 15000;
// History doesn't need to be near-real-time, just eventually consistent without requiring an
// app restart — a passenger's rating can land any time after their ride completes.
const HISTORY_REFRESH_POLL_MS = 5000;
// THE GPS transmission cadence. Every sender in this file (the scheduled watcher tick, the native
// position watch, the app-resume catch-up) must pass claimTransmitSlot() before sending, which
// admits at most one transmission per GPS_TRANSMISSION_INTERVAL_MS — so this constant is the
// single source of truth for how often a ping reaches the backend, however many timers ask.
//
// Deliberately TIME-based with no distance/movement filter on the sending decision, so a
// stationary tricycle reports on exactly the same 5-second cadence as a moving one and a
// distanceInterval on the native watch can never suppress the scheduled update. Transmission only:
// UI screen refreshes are unrelated to this and cannot produce a GPS record.
const GPS_TRANSMISSION_INTERVAL_MS = 5000;
// Timer-drift allowance on the transmit-slot gate (claimTransmitSlot): a scheduled tick that
// fires slightly before the 5s boundary still gets its slot. Small enough that two sends can
// never land closer than 4.5s apart, so it cannot create a second transmitter or a duplicate.
const TRANSMIT_SLOT_TOLERANCE_MS = 500;
// How long the app can sit backgrounded before a resume is treated as needing an immediate
// catch-up ping rather than just waiting for the next natural watcher tick — one interval's
// worth of gap is the threshold, so the visible gap after resuming is bounded to roughly the
// actual time spent backgrounded, not "backgrounded time + up to another interval."
const BACKGROUND_CATCHUP_THRESHOLD_MS = GPS_TRANSMISSION_INTERVAL_MS;
// Unsent readings kept across a mobile-data drop (about 8 minutes at the 5s cadence). With the
// reading being sent, this fills the batch endpoint's limit of 100 per request.
const MAX_PENDING_PINGS = 99;
// When a fresh fix is slow, the phone's last fix is sent instead if it is at most this old, with
// the time it was really taken. Older than this, nothing is sent: it would not be a live position.
const RECENT_FIX_MAX_AGE_MS = 10000;

interface PendingPing {
  latitude: number;
  longitude: number;
  speed_kmh: number;
  heading_deg: number;
  recorded_at: string;
}

interface DriverShiftContextType {
  isOnline: boolean;
  setIsOnline: (online: boolean) => void;
  telemetryStatus: 'online' | 'no_signal' | 'offline';
  autoOfflineRemainingSeconds: number | null;
  isAvailable: boolean;
  setIsAvailable: (avail: boolean) => void;
  trackingMode: 'mobile_app' | 'iot_device';
  /** Set by TMO (Final Confirmation / Tricycle Details); read-only in the app. */
  iotDeviceId: string;
  /** Real device GPS only — null until a fix has actually been obtained. Never a fake/default
   * coordinate; screens that need a location must guard for null and show LocationPendingView. */
  currentLat: number | null;
  currentLng: number | null;
  isLocatingDriver: boolean;
  locationError: string | null;
  retryLocation: () => void;
  speedKmh: number;
  headingDeg: number;
  violations: ViolationCitation[];
  /** True only while the FIRST fetch is in flight — background poll refreshes never flip this
   * back on, so an already-populated list doesn't flash a spinner every 15s. */
  isLoadingViolations: boolean;
  /** Set when the most recent fetch failed. Cleared as soon as one succeeds. Screens should only
   * treat this as a blocking error state when `violations` is still empty — a failed background
   * refresh shouldn't hide a list that already loaded successfully. */
  violationsError: string | null;
  refreshViolations: () => Promise<void>;
  submitViolationAppeal: (
    violationId: number,
    reason: string,
    proof?: { uri: string; name: string; type: string }
  ) => Promise<void>;
  activeSpeedWarning: boolean;
  codingWarning: CodingWarning | null;
  incomingBooking: IncomingBooking | null;
  setIncomingBooking: (booking: IncomingBooking | null) => void;
  /** Every ride request currently offered to this driver (several passengers can book nearby at
   * once). `incomingBooking` is the one the driver opened; with exactly one request it opens by
   * itself, with more the driver picks from the list. */
  incomingRequests: IncomingBooking[];
  activeBooking: IncomingBooking | null;
  setActiveBooking: (booking: IncomingBooking | null) => void;
  rideState: 'idle' | 'dispatch' | 'accepted' | 'arrived' | 'in_transit' | 'fare_collect';
  setRideState: (state: 'idle' | 'dispatch' | 'accepted' | 'arrived' | 'in_transit' | 'fare_collect') => void;
  fareToCollect: number | null;
  setFareToCollect: (fare: number | null) => void;
  todayEarnings: number;
  completedTripsCount: number;
  totalCompletedRides: number;
  averageRating: number | null;
  historyList: RideHistoryItem[];
  acceptBooking: () => void;
  /** Declines the given request, or the opened one when no id is given. */
  declineBooking: (bookingId?: number | string) => void;
  /** Removes requests whose offer time has run out (no server call: an offer that ran out is
   * already gone server-side). With none left, the app goes back to the home screen. */
  dropExpiredRequests: () => void;
  setStatusArrived: () => void;
  setStatusInTransit: () => void;
  completeTrip: () => void;
  finishAndCollectFare: () => void;
  /** Driver-initiated cancellation of the active booking — only valid while still 'accepted'
   * (pickup/en-route phase, before "Arrived"). The backend enforces this window independently;
   * this resolves to false (and shows a toast) if the backend rejects it, e.g. because the
   * driver already tapped Arrived on another device/tab in the meantime. */
  cancelActiveBooking: () => Promise<boolean>;
}

const DriverShiftContext = createContext<DriverShiftContextType | null>(null);

export function DriverShiftProvider({ children }: { children: ReactNode }) {
  const { driver, refreshProfile } = useDriverAuth();
  const { showToast } = useToast();

  // Requirements 1 & 9: Every new login/session starts Offline until the driver manually taps Online.
  const [isOnline, setIsOnlineState] = useState<boolean>(false);
  const [isAvailable, setIsAvailableState] = useState<boolean>(false);

  // Authoritative telemetry connection state & countdown tracker
  const [telemetryStatus, setTelemetryStatus] = useState<'online' | 'no_signal' | 'offline'>('offline');
  const [autoOfflineRemainingSeconds, setAutoOfflineRemainingSeconds] = useState<number | null>(null);
  const lastSuccessfulTelemetryAtRef = useRef<number | null>(null);
  const wasNoSignalRef = useRef<boolean>(false);
  const autoOfflineTimeoutReachedRef = useRef<boolean>(false);
  const pollPendingRequestsRef = useRef<() => Promise<void>>(() => Promise.resolve());

  // Guards the persistence effect below from overwriting before initialization
  const hasRestoredOnlineRef = useRef(false);

  // Mirrored to AsyncStorage so background tasks know the authoritative offline state
  useEffect(() => {
    if (!hasRestoredOnlineRef.current) return;
    AsyncStorage.setItem(IS_ONLINE_STORAGE_KEY, String(isOnline)).catch(() => {});
  }, [isOnline]);

  // Logout is an explicit Offline: the backend sets drivers.is_online = false,
  // and local shift state resets to Offline.
  const hadDriverRef = useRef(false);
  useEffect(() => {
    if (driver) {
      hadDriverRef.current = true;
      return;
    }
    if (!hadDriverRef.current) return;
    hadDriverRef.current = false;
    setIsOnlineState(false);
    setIsAvailableState(false);
    setTelemetryStatus('offline');
    setAutoOfflineRemainingSeconds(null);
    lastSuccessfulTelemetryAtRef.current = null;
    wasNoSignalRef.current = false;
    autoOfflineTimeoutReachedRef.current = false;
    stopBackgroundUpdates();
  }, [driver]);

  // Startup safety check: App always starts Offline locally. If a previous killed session left
  // an OS-level background task running, reconcile and stop it here. An online shift that is
  // still within the 10-minute telemetry window is resumed afterwards (see the driver-sync effect),
  // which waits on this promise so the stop can never land after tracking restarts.
  const startupResetRef = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    startupResetRef.current = (async () => {
      setIsOnlineState(false);
      setIsAvailableState(false);
      setTelemetryStatus('offline');
      setAutoOfflineRemainingSeconds(null);
      hasRestoredOnlineRef.current = true;
      await AsyncStorage.setItem(IS_ONLINE_STORAGE_KEY, 'false').catch(() => {});

      if (Platform.OS === 'web') return;
      try {
        if (typeof Location?.hasStartedLocationUpdatesAsync === 'function') {
          const started = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME).catch(() => false);
          if (started) {
            await Location.stopLocationUpdatesAsync(LOCATION_TASK_NAME).catch(() => {});
          }
        }
      } catch {
        // Native module unavailable or permissions denied
      }
    })();
  }, []);

  const [trackingMode, setTrackingMode] = useState<'mobile_app' | 'iot_device'>(
    driver?.tricycle?.activeTrackingMode || 'mobile_app'
  );
  const [iotDeviceId, setIotDeviceId] = useState<string>(
    driver?.tricycle?.iotDeviceId || ''
  );

  // Mirrored to AsyncStorage so the background location task (locationTask.ts) — which runs
  // outside the React tree and cannot read this state directly — knows whether it's still
  // allowed to send (only when tracking mode is 'mobile_app', same rule the foreground path uses).
  useEffect(() => {
    AsyncStorage.setItem(TRACKING_MODE_STORAGE_KEY, trackingMode).catch(() => {});
  }, [trackingMode]);

  // DriverShiftProvider mounts at the app root, before DriverAuthProvider has restored/logged in a
  // driver, so the two useState initialisers above can never see the real server values. The
  // tracking method is set by TMO only (Final Confirmation / Tricycle Details), so this simply
  // mirrors whatever the server's profile says — including after a refreshProfile() picks up a
  // change TMO made mid-session (see setIsOnline and sendPing below).
  useEffect(() => {
    if (!driver) return;
    setTrackingMode(driver.tricycle?.activeTrackingMode === 'iot_device' ? 'iot_device' : 'mobile_app');
    setIotDeviceId(driver.tricycle?.iotDeviceId || '');
  }, [driver?.id, driver?.tricycle?.activeTrackingMode, driver?.tricycle?.iotDeviceId]);

  // Real device GPS — no seeded/default coordinate. Starts null; the mount effect below (and,
  // while online, the continuous watcher) are the only things that ever set a real fix.
  const [currentLat, setCurrentLat] = useState<number | null>(null);
  const [currentLng, setCurrentLng] = useState<number | null>(null);
  const [speedKmh, setSpeedKmh] = useState<number>(0);
  const [headingDeg, setHeadingDeg] = useState<number>(0);
  const { isLocating: isLocatingDriver, error: locationError, requestCurrentLocation } = useCurrentLocation();

  // Readings whose send failed, newest last, flushed with the next reading via the batch endpoint.
  // Bounded to MAX_PENDING_PINGS: a long outage drops the oldest, never grows without limit.
  const pendingPingsRef = useRef<PendingPing[]>([]);
  // The time of the last fix sent, so a slow tick never resends the same cached fix.
  const lastSentFixAtRef = useRef(0);
  // When the app last transitioned to background/inactive — used by the AppState effect below to
  // decide whether a resume needs an immediate catch-up ping.
  const wentBackgroundAtRef = useRef<number | null>(null);

  // Real violations only — fetched from the backend (see the effect below). No hardcoded demo
  // records: an empty list here means the driver genuinely has none yet, or they haven't loaded.
  const [violations, setViolations] = useState<ViolationCitation[]>([]);
  const [isLoadingViolations, setIsLoadingViolations] = useState<boolean>(true);
  const [violationsError, setViolationsError] = useState<string | null>(null);

  const [activeSpeedWarning, setActiveSpeedWarning] = useState<boolean>(false);
  const [codingWarning, setCodingWarning] = useState<CodingWarning | null>(null);

  const [incomingBooking, setIncomingBooking] = useState<IncomingBooking | null>(null);
  const [incomingRequests, setIncomingRequests] = useState<IncomingBooking[]>([]);
  const [activeBooking, setActiveBooking] = useState<IncomingBooking | null>(null);
  const [rideState, setRideState] = useState<'idle' | 'dispatch' | 'accepted' | 'arrived' | 'in_transit' | 'fare_collect'>('idle');
  // A booked ride the driver is carrying out right now. GPS keeps being tracked (including in the
  // background) for the whole trip even if the driver is Offline — e.g. after an app restart
  // mid-ride, which always starts Offline but restores the active ride — so the passenger's live
  // map and the backend's stale-GPS checks never go blind mid-trip.
  const hasActiveTrip =
    !!activeBooking && (rideState === 'accepted' || rideState === 'arrived' || rideState === 'in_transit');
  const shouldTrackGps = isOnline || hasActiveTrip;
  // Mirrored for the background location task, which cannot read this state (see locationTask.ts).
  useEffect(() => {
    AsyncStorage.setItem(ACTIVE_TRIP_STORAGE_KEY, String(hasActiveTrip)).catch(() => {});
  }, [hasActiveTrip]);
  const [fareToCollect, setFareToCollect] = useState<number | null>(null);

  // Starts empty and is filled from the driver's real booking history — never placeholder rides
  // (which used to show, and feed earnings, until the request returned or if it failed).
  const [historyList, setHistoryList] = useState<RideHistoryItem[]>([]);

  const addToHistory = (item: RideHistoryItem) => {
    setHistoryList((prev) => [item, ...prev]);
  };

  // Single source of truth for every "completed rides" statistic shown anywhere in this app
  // (Home, Earnings, Profile) — all derived from the same real, backend-scoped historyList
  // (see the fetchHistory effect below) instead of separate frozen/hardcoded counters, so they
  // can never drift apart or show a fake non-zero default for a driver with no rides yet.
  const completedHistory = useMemo(
    () => historyList.filter((h) => h.status === 'completed'),
    [historyList]
  );

  const isToday = (item: RideHistoryItem) => {
    const d = rideDate(item);
    const now = new Date();
    return (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    );
  };

  const todaysCompletedHistory = useMemo(
    () => completedHistory.filter((h) => isToday(h)),
    [completedHistory]
  );

  const todayEarnings = useMemo(
    () => todaysCompletedHistory.reduce((sum, h) => sum + h.fare, 0),
    [todaysCompletedHistory]
  );
  const completedTripsCount = todaysCompletedHistory.length;
  const totalCompletedRides = completedHistory.length;

  // Overall average of this driver's own received ratings only — computed from the same
  // completed-rides list as everything else above, so it always agrees with Completed Rides/
  // Earnings for the same driver and updates as soon as a new rating is fetched, instead of the
  // stale rating snapshot cached once at login.
  const averageRating = useMemo(() => {
    const rated = completedHistory.filter(
      (h): h is RideHistoryItem & { rating: number } => h.rating != null
    );
    if (rated.length === 0) return null;
    return rated.reduce((sum, h) => sum + h.rating, 0) / rated.length;
  }, [completedHistory]);

  useEffect(() => {
    const cs = driver?.codingStatus || driver?.tricycle?.codingStatus;
    if (!cs || !cs.is_restricted_today) {
      setCodingWarning(null);
      return;
    }

    // Wait until violations have loaded before computing the warning to prevent flicker
    if (isLoadingViolations) {
      return;
    }

    const dayName = cs.restricted_days?.[0] || 'Today';
    const digitText =
      cs.last_digit != null
        ? `Ending digit ${cs.last_digit}`
        : cs.restricted_digits?.length
        ? `Ending digits ${cs.restricted_digits.join(', ')}`
        : '';
    const ruleInfo = digitText ? `${dayName} • ${digitText}` : dayName;

    // Check if an actual confirmed coding violation record exists in the database for today
    const isRecordedToday = (isoDate?: string | null) => {
      if (!isoDate) return false;
      const d = new Date(isoDate);
      if (isNaN(d.getTime())) return false;
      const now = new Date();
      return (
        d.getFullYear() === now.getFullYear() &&
        d.getMonth() === now.getMonth() &&
        d.getDate() === now.getDate()
      );
    };

    const isCodingViolation = (v: ViolationCitation) => {
      const type = (v.type || '').toLowerCase();
      const title = (v.title || '').toLowerCase();
      return (
        type === 'color_coding' ||
        type.includes('coding') ||
        title.includes('coding') ||
        title.includes('color coding')
      );
    };

    const confirmedViolation = violations.find(
      (v) => isCodingViolation(v) && isRecordedToday(v.detectedAt) && v.status !== 'resolved'
    );

    const isViolation = !!confirmedViolation;
    const fineAmount = confirmedViolation?.fine ?? cs.fine_amount ?? 500;
    const fineText = `Municipal Fine: ₱${Number(fineAmount).toFixed(2)}`;

    if (isViolation) {
      setCodingWarning({
        isViolation: true,
        title: 'Coding Restriction Violation',
        day: dayName,
        lastDigit: cs.last_digit,
        ruleInfo,
        advisory: 'Violation recorded for operating on a restricted coding day.',
        fineAmount,
        fineText,
        description: `${ruleInfo} — ${fineText}`,
        colorHex: cs.color_hex || '#EF4444',
      });
    } else {
      setCodingWarning({
        isViolation: false,
        title: 'Coding Restriction Today',
        day: dayName,
        lastDigit: cs.last_digit,
        ruleInfo,
        advisory: 'This vehicle is restricted from operation today.',
        fineAmount: null,
        fineText: null,
        description: `${ruleInfo} — This vehicle is restricted from operation today.`,
        colorHex: cs.color_hex || '#F59E0B',
      });
    }
  }, [driver, violations, isLoadingViolations]);

  const applyLocationFix = (coords: { lat: number; lng: number } | null) => {
    if (__DEV__) console.log('[driver-loc] initial fix from useCurrentLocation:', coords);
    if (!coords) return;
    setCurrentLat(coords.lat);
    setCurrentLng(coords.lng);
  };

  // Tracker mode: the position the installed tracker last sent to the server (GET /driver/status).
  // Returns false when the tracker has not reported a position yet.
  const applyTrackerPosition = (status: any): boolean => {
    if (typeof status?.current_lat !== 'number' || typeof status?.current_lng !== 'number') return false;
    setCurrentLat(status.current_lat);
    setCurrentLng(status.current_lng);
    return true;
  };

  // Real GPS, obtained the moment the driver is known — independent of online status, so Home
  // shows the driver's actual position even before they go online (see LocationPendingView for
  // what renders while this is in flight or if it fails). In tracker mode the unit's position is
  // the tracker's, so the phone's GPS is used only if the tracker has never reported one.
  useEffect(() => {
    if (!driver) return;
    if (trackingMode === 'iot_device') {
      driverApi
        .getOnlineStatus()
        .then((status) => {
          if (!applyTrackerPosition(status)) return requestCurrentLocation().then(applyLocationFix);
        })
        .catch(() => requestCurrentLocation().then(applyLocationFix));
      return;
    }
    requestCurrentLocation().then(applyLocationFix);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [driver?.id, trackingMode]);

  const retryLocation = () => {
    requestCurrentLocation().then(applyLocationFix);
  };

  // Single send path used by the scheduled 15s watcher tick, the position-watch fallback and the
  // AppState catch-up ping below — all of which must win claimTransmitSlot() first. Readings still
  // pending from failed sends go with this one through the batch endpoint, so a mobile-data drop
  // delays them instead of losing them. The queue is taken out before the request: a send can
  // take up to 15s, so the next tick must not send (or later overwrite) the same readings.
  const sendPing = async (ping: PendingPing) => {
    const reading = { ...ping, heading_deg: Math.round(ping.heading_deg) };
    const queued = pendingPingsRef.current;
    pendingPingsRef.current = [];
    try {
      if (queued.length) {
        await driverApi.sendTelematicsBatch([...queued, reading]);
      } else {
        await driverApi.sendTelematics(reading);
      }

      lastSuccessfulTelemetryAtRef.current = Date.now();
      if (wasNoSignalRef.current) {
        wasNoSignalRef.current = false;
        showToast('Internet connection restored. GPS tracking resumed.', 'success');
      }
      setTelemetryStatus('online');
      setAutoOfflineRemainingSeconds(null);
    } catch (err: any) {
      // 409: TMO has put this unit on its installed tracker, so the phone must stop sending.
      // Refreshing the profile switches trackingMode, which stops the phone's GPS sender.
      if (err?.status === 409) {
        refreshProfile();
        return;
      }
      // 422: the server refused these readings. Retrying can never succeed, and keeping them
      // would make every later batch fail with them.
      if (err?.status === 422) {
        if (__DEV__) console.warn('[telemetry] readings refused by the server, dropped:', err?.message || err);
        return;
      }
      if (__DEV__) {
        console.warn('[telemetry] sendPing failed, queued for retry:', err?.message || err);
      }
      pendingPingsRef.current = [...queued, reading, ...pendingPingsRef.current].slice(-MAX_PENDING_PINGS);
    }
  };

  // Authoritative telemetry cadence & auto-offline timer (Requirements 3, 4, 8)
  useEffect(() => {
    if (!isOnline) {
      setTelemetryStatus('offline');
      setAutoOfflineRemainingSeconds(null);
      wasNoSignalRef.current = false;
      return;
    }

    const checkCadence = async () => {
      // Absorb background task's send timestamp if more recent
      try {
        const bgSent = Number((await AsyncStorage.getItem(LAST_SENT_AT_STORAGE_KEY)) || 0);
        if (Number.isFinite(bgSent) && bgSent > (lastSuccessfulTelemetryAtRef.current || 0)) {
          lastSuccessfulTelemetryAtRef.current = bgSent;
        }
      } catch {}

      const lastSuccess = lastSuccessfulTelemetryAtRef.current;
      if (!lastSuccess) return;

      const elapsedSeconds = Math.floor((Date.now() - lastSuccess) / 1000);

      if (elapsedSeconds <= 60) {
        if (wasNoSignalRef.current) {
          wasNoSignalRef.current = false;
          showToast('Internet connection restored. GPS tracking resumed.', 'success');
        }
        setTelemetryStatus('online');
        setAutoOfflineRemainingSeconds(null);
      } else if (elapsedSeconds < 600) {
        wasNoSignalRef.current = true;
        setTelemetryStatus('no_signal');
        setAutoOfflineRemainingSeconds(600 - elapsedSeconds);
      } else {
        // 10 minutes exceeded
        if (!autoOfflineTimeoutReachedRef.current) {
          autoOfflineTimeoutReachedRef.current = true;
          setTelemetryStatus('offline');
          setAutoOfflineRemainingSeconds(0);
          setIsOnlineState(false);
          setIsAvailableState(false);
          AsyncStorage.setItem(IS_ONLINE_STORAGE_KEY, 'false').catch(() => {});
          showToast('You have been offline for 10 minutes. You are now Offline.', 'info');
        }
      }
    };

    checkCadence();
    const interval = setInterval(checkCadence, 1000);
    return () => clearInterval(interval);
  }, [isOnline]);

  // ── GPS transmission ownership + the shared cross-context cadence stamp ────────────────────
  // Exactly ONE side may write a record per 15s window, and which side that is follows the app
  // state: active → this file's scheduled pollOnce() interval; backgrounded → locationTask.ts
  // (the OS background location task). The handover is persisted because locationTask.ts runs
  // outside the React tree and must reach the same decision on its own, including across a
  // headless relaunch. It fails closed: a stale value can only delay a send, never enable two.
  // Web is untouched — there is no background task in a browser tab, so the scheduled tick below
  // stays the one and always-favourable sender and this flag is simply never changed.
  const transmitterRef = useRef<GpsTransmitter>('foreground');
  const setTransmitter = (next: GpsTransmitter) => {
    if (Platform.OS === 'web') return;
    transmitterRef.current = next;
    // Always persisted, even when the ref already matches: the ref starts as 'foreground' on
    // every launch while storage may still hold 'background' from a session that was swiped away
    // while backgrounded — skipping the write left the background task sending beside the
    // foreground tick (two records ~2s apart per fix).
    AsyncStorage.setItem(GPS_TRANSMITTER_STORAGE_KEY, next).catch(() => {});
  };

  // The single gate every GPS transmission must pass through before it can reach the backend.
  // It admits at most one transmission per GPS_TRANSMISSION_INTERVAL_MS, no matter which timer
  // asks — this is what stops the scheduled tick, the native position watch, the resume
  // catch-up and the background location task from each writing their own record for the same
  // moment. Synchronous check-and-set, so two timers firing in the same JS turn can never both
  // win it.
  const lastTransmitSlotRef = useRef(0);
  const claimTransmitSlot = (): { at: number; previous: number } | null => {
    const now = Date.now();
    const previous = lastTransmitSlotRef.current;
    // TRANSMIT_SLOT_TOLERANCE_MS: the slot is stamped when the claim runs (after an async storage
    // read), while the 5s setInterval fires on its own schedule — so the next tick routinely
    // lands a few ms-to-~hundreds of ms short of exactly 5000ms after the previous stamp. A strict
    // `< 5000` rejected that tick and turned the cadence into alternating 5s/10s gaps.
    if (now - previous < GPS_TRANSMISSION_INTERVAL_MS - TRANSMIT_SLOT_TOLERANCE_MS) return null;
    lastTransmitSlotRef.current = now;
    // Publish the claim to the one place the background task can read (it cannot see this ref).
    // Written at claim time rather than after the send: the window is consumed either way, and
    // it is what keeps the cadence continuous across the foreground→background handover instead
    // of restarting the 15s count every time the app changes state.
    AsyncStorage.setItem(LAST_SENT_AT_STORAGE_KEY, String(now)).catch(() => {});
    return { at: now, previous };
  };
  // Hands a claimed slot back when the sender that took it never obtained a fix to send — a
  // single GPS hiccup must not hold the 15-second window shut and block the fallback paths (or
  // stretch the next scheduled tick past its interval).
  const rollbackTransmitSlot = (claim: { at: number; previous: number } | null) => {
    if (claim && lastTransmitSlotRef.current === claim.at) {
      lastTransmitSlotRef.current = claim.previous;
      // Compare-and-set on the persisted copy too: only roll it back if nobody else has claimed
      // the window in the meantime, so restoring our slot can never erase a claim the background
      // task just published (which would otherwise let it send twice inside one interval).
      AsyncStorage.getItem(LAST_SENT_AT_STORAGE_KEY)
        .then((stored) => {
          if (Number(stored || 0) !== claim.at) return null;
          return AsyncStorage.setItem(LAST_SENT_AT_STORAGE_KEY, String(claim.previous));
        })
        .catch(() => {});
    }
  };
  // Absorb the persisted stamp — written by the background task while this side was backgrounded —
  // into the in-memory slot before claiming, so a ping that just went out from the background is
  // not followed by an "immediate" foreground ping seconds later. Purely monotonic; the sync
  // check-and-set above remains the authoritative gate.
  const hydrateTransmitSlot = async () => {
    try {
      const persisted = Number((await AsyncStorage.getItem(LAST_SENT_AT_STORAGE_KEY)) || 0);
      if (Number.isFinite(persisted) && persisted > lastTransmitSlotRef.current) {
        lastTransmitSlotRef.current = persisted;
      }
    } catch {
      // Storage unavailable — the in-memory slot still guards this side on its own.
    }
  };
  // The one claim path every sender uses: hydrate first, then the synchronous check-and-set.
  const claimTransmitSlotAsync = async () => {
    await hydrateTransmitSlot();
    return claimTransmitSlot();
  };

  // ── OS background location lifecycle ──────────────────────────────────────────────────────
  // startLocationUpdatesAsync()/stopLocationUpdatesAsync() are called from exactly two places —
  // the watcher effect (start on online, stop in its cleanup) and the startup reconciliation
  // above (stop an orphan) — both of them idempotent, so online → running, offline → stopped,
  // and no path can end up with two live registrations. Best-effort throughout: a refused
  // background permission, a missing native module or an environment that cannot host background
  // location all degrade to "no background delivery", never to a crash or a weaker foreground
  // path — the scheduled tick and the position watch below keep working exactly as before.
  const startBackgroundUpdates = async (): Promise<boolean> => {
    if (Platform.OS === 'web') return false;
    try {
      if (await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME)) return true;
      // The OS requires its own "always"/background grant on top of the foreground one already
      // requested. Asked here — at the moment tracking actually begins — never forced, and a
      // denial simply means background delivery stays off.
      const { status } = await Location.requestBackgroundPermissionsAsync();
      if (status !== 'granted') {
        if (__DEV__) {
          console.warn('[telemetry:bg] background location permission not granted — background GPS stays off, foreground tracking continues.');
        }
        return false;
      }
      await Location.startLocationUpdatesAsync(LOCATION_TASK_NAME, {
        accuracy: Location.Accuracy.High,
        // Sampling rate only — locationTask.ts decides whether a fix is transmitted (15s).
        timeInterval: GPS_FIX_DELIVERY_INTERVAL_MS,
        // No displacement filter: a stationary tricycle must still produce a fix every cycle,
        // which is exactly what the 15s scheduled update requires.
        distanceInterval: 0,
        activityType: Location.ActivityType.AutomotiveNavigation,
        // Never let the OS pause delivery while the tricycle is parked — a parked unit is still
        // a unit the coding-violation record needs to locate.
        pausesUpdatesAutomatically: false,
        showsBackgroundLocationIndicator: true,
        // Required for sustained delivery on Android 8+ (and it also covers the background
        // permission there): the OS keeps the app alive behind a user-visible notification
        // instead of freezing it shortly after it backgrounds. The permissions it needs are
        // already declared in app.json (FOREGROUND_SERVICE, FOREGROUND_SERVICE_LOCATION,
        // ACCESS_BACKGROUND_LOCATION) and the Expo config plugin enables the service.
        foregroundService: {
          notificationTitle: 'Trivora Driver',
          notificationBody: 'Sending GPS while you are on shift or on a trip',
          notificationColor: '#182B62',
        },
      });
      return true;
    } catch (err) {
      if (__DEV__) console.warn('[telemetry:bg] could not start background location updates:', err);
      return false;
    }
  };
  const stopBackgroundUpdates = () => {
    if (Platform.OS === 'web') return;
    Location.stopLocationUpdatesAsync(LOCATION_TASK_NAME).catch(() => {});
  };

  // Continuous real-GPS tracking while online — the same trigger condition the old simulated
  // interval used, since every state that needs live position (available, dispatched, en route to
  // pickup, in transit) is only reachable while online. Every fix is applied to the UI, and
  // transmission happens through claimTransmitSlot() on a fixed 15-second schedule with no
  // distance/movement filter — so a stationary tricycle still reports on the same cadence as a
  // moving one (required for reliable coding-violation GPS coverage while parked).
  //
  // Actual sending path: the fixed-timer poll (pollOnce below) is the primary and scheduled
  // sender. The native position watch underneath is a fallback sender only — a passive watch has
  // no guaranteed schedule (observed directly against this project's backend logs: it sent
  // reliably for a few cycles then silently stopped firing while the app was still open, iOS's
  // Balanced accuracy deciding there was "nothing new" to report), so it is never allowed to set
  // the cadence, only to cover a window the scheduled tick failed to. Both go through the same
  // slot gate, so their combined output is still exactly one record per interval.
  //
  // Background delivery: locationTask.ts registers the TaskManager task that keeps receiving
  // fixes while the app is backgrounded/screen-locked (same 15s cadence by contract), and THIS
  // effect is the single place that starts and stops it — startBackgroundUpdates() once the
  // foreground permission is in hand (it also requests the background permission the OS
  // requires), stopBackgroundUpdates() in the cleanup below. So online → background delivery
  // running; offline / tracking-mode change / driver change → cleanup stops it. Transmission
  // then follows the ownership flag: while this app is active, pollOnce() below owns the cadence
  // and the task only feeds the UI; the moment the app backgrounds the AppState effect below
  // hands the cadence over to the task. One sender at a time, both paced by the shared stamp.
  //
  // Web: background tasks don't exist in a browser tab, so web always uses the same poll, and
  // sends directly from here (never via locationTask.ts, which only registers on native).
  useEffect(() => {
    // Also gated on `driver`, not just `isOnline` — DriverShiftProvider wraps the whole app
    // including the pre-login screens, and `isOnline` already defaults to true, so without this
    // the watcher would start (and call sendTelematics with no auth token yet, producing 401s)
    // before the driver has even logged in. Runs while Online or while carrying out an active
    // trip (shouldTrackGps).
    if (!shouldTrackGps || !driver) return;

    // Installed-tracker mode: the tracker, not this phone, reports the unit's position. Show the
    // position it last sent to the server, and follow its signal for No Signal / auto-Offline,
    // instead of the phone's own GPS (which TMO never sees in this mode).
    if (trackingMode === 'iot_device') {
      let stopped = false;
      const pollTracker = async () => {
        try {
          const status = await driverApi.getOnlineStatus();
          if (stopped) return;
          if (typeof status?.seconds_since_last_location === 'number') {
            lastSuccessfulTelemetryAtRef.current = Date.now() - status.seconds_since_last_location * 1000;
          }
          applyTrackerPosition(status);
        } catch {
          // A failed read leaves the last position; the next tick tries again.
        }
      };
      pollTracker();
      const trackerTimer = setInterval(pollTracker, GPS_TRANSMISSION_INTERVAL_MS);
      return () => {
        stopped = true;
        clearInterval(trackerTimer);
      };
    }

    let cancelled = false;
    let activePollTimer: ReturnType<typeof setInterval> | null = null;
    let bgEventSubscription: { remove: () => void } | null = null;

    // Own the cadence for as long as this run of the watcher is what's driving the app. Seeded
    // from the real app state rather than assumed, so a run that begins while already
    // backgrounded hands the cadence straight to the OS task instead of to a foreground timer
    // the OS has suspended. An unknown/null state counts as foreground — failing toward the
    // long-verified scheduled tick is the safe direction (and it is the normal state at mount).
    setTransmitter(AppState.currentState === 'background' ? 'background' : 'foreground');

    // Updates only the on-screen state (map position, heading, speed) — never sends anything.
    // Shared by the web poll and the native background-task event listener below.
    const applyFixState = (coords: { latitude: number; longitude: number; heading: number | null; speed: number | null }) => {
      const { latitude, longitude, heading, speed } = coords;
      if (__DEV__) {
        console.log(`[driver-heading] latitude=${latitude}`);
        console.log(`[driver-heading] longitude=${longitude}`);
        console.log(`[driver-heading] heading=${heading} (expo-location coords.heading, degrees 0-360, -1/null = unknown)`);
      }
      setCurrentLat(latitude);
      setCurrentLng(longitude);

      // Heading/speed are only reliable while actually moving — expo-location reports -1 (or
      // null) when they can't be determined, in which case the last known value is kept
      // rather than snapping the marker's rotation or the speed readout to zero/garbage.
      const nextHeading = heading != null && heading >= 0 ? heading : null;
      const nextSpeedKmh = speed != null && speed >= 0 ? Number((speed * 3.6).toFixed(1)) : null;
      if (nextHeading != null) setHeadingDeg(nextHeading);
      if (nextSpeedKmh != null) {
        setSpeedKmh(nextSpeedKmh);
        setActiveSpeedWarning(nextSpeedKmh > MUNICIPAL_SPEED_LIMIT_KMH);
      }
      return { nextHeading, nextSpeedKmh };
    };

    // Shared by web and the Expo-Go/foreground-fallback path below. Actively asks for a fresh fix
    // on a fixed timer rather than trusting a passive watch (watchPositionAsync/browser
    // watchPosition) to call back on its own schedule — observed directly against this project's
    // real backend logs: the passive watcher sent reliably for a few cycles then silently stopped
    // firing altogether while the app was still open and connected (iOS's Balanced accuracy can
    // decide there's "nothing new" to report and stop invoking the callback, regardless of
    // distanceInterval). Explicitly polling guarantees a request every interval regardless of
    // whether the native layer thinks the position "changed."
    // Web preview only: a laptop browser rarely produces a new fix (no GPS chip, and it keeps
    // returning its saved one with the original time). The computer isn't moving, so its last
    // position is still where it is now: keep it for the session and send it with the current
    // time, or the unit goes No Signal after 60 s. Phones are unaffected.
    let webLastPosition: Location.LocationObject | null = null;

    const pollOnce = async () => {
      // Claim this cycle's transmission slot up front, anchored to the TICK rather than to
      // however long the fix takes. Recording the slot only after a variable-length GPS fix
      // would let a slow fix drift the cadence past 15s (and a fast one silently skip a tick);
      // anchoring here keeps the schedule exact. A denied claim just means another sender has
      // already covered this window — the on-screen position still updates either way.
      const slot =
        trackingMode === 'mobile_app' && transmitterRef.current === 'foreground'
          ? await claimTransmitSlotAsync()
          : null;
      const releaseSlot = () => rollbackTransmitSlot(slot);

      try {
        // maxAge: a days-old cached fix must never move the marker/camera to where the device used to be.
        const lastKnown = await Location.getLastKnownPositionAsync({ maxAge: 60_000 }).catch(() => null);
        if (lastKnown && !cancelled) {
          applyFixState(lastKnown.coords);
        }

        const timeoutPromise = new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000));
        const fresh = await Promise.race([
          Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }).catch(() => null),
          timeoutPromise,
        ]);

        // A slow fresh fix must not cost this reading: a fix from the last few seconds is still
        // the tricycle's position, sent with the time it was really taken.
        const recentFix =
          lastKnown && Date.now() - lastKnown.timestamp <= RECENT_FIX_MAX_AGE_MS && lastKnown.timestamp > lastSentFixAtRef.current
            ? lastKnown
            : null;
        if (Platform.OS === 'web' && (fresh ?? lastKnown)) webLastPosition = (fresh ?? lastKnown) as Location.LocationObject;
        const position = Platform.OS === 'web' ? fresh ?? lastKnown ?? webLastPosition : fresh ?? recentFix;

        if (cancelled || !position) {
          // No fix to send — hand the slot back so the position watch can still cover this window.
          releaseSlot();
          return;
        }
        const { nextHeading, nextSpeedKmh } = applyFixState(position.coords);
        if (slot) {
          // Transmission (not UI refresh): the one scheduled GPS send. The claim already
          // guarantees this record is at least 15 seconds after the previous one.
          lastSentFixAtRef.current = position.timestamp;
          sendPing({
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
            speed_kmh: nextSpeedKmh ?? speedKmh,
            heading_deg: nextHeading ?? headingDeg,
            recorded_at: new Date(Platform.OS === 'web' ? Date.now() : position.timestamp).toISOString(),
          });
        }
      } catch {
        // Transient GPS hiccup — release the slot so the window isn't held shut, and simply
        // try again next tick.
        releaseSlot();
      }
    };

    (async () => {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (cancelled || status !== 'granted') return;

        // Initial instant poll — before the background-permission request below. On a first
        // Online that request opens Android's "Allow all the time" prompt, and waiting for the
        // driver to answer it kept the unit off TMO Live Monitoring (no GPS yet) for that long.
        await pollOnce();
        if (cancelled) return;

        // Hand the OS the ability to keep delivering fixes while this app is backgrounded —
        // once, after the foreground grant is in place, and only in mobile-GPS mode (in IoT mode
        // the device itself transmits, so the app must not add a second background source).
        if (trackingMode === 'mobile_app') {
          const started = await startBackgroundUpdates();
          if (cancelled && started) {
            // The effect was cleaned up while the permission dialog was up — don't leave a
            // registration behind that nothing in this tree will ever stop again.
            stopBackgroundUpdates();
            return;
          }
          if (__DEV__ && started) console.log('[telemetry:bg] background location updates running');
        }

        // The scheduled GPS_TRANSMISSION_INTERVAL_MS (5-second) transmission cadence. Nothing else — not a UI refresh, not the
        // position watch — is allowed to set the rate at which GPS reaches the backend.
        activePollTimer = setInterval(pollOnce, GPS_TRANSMISSION_INTERVAL_MS);

        // Native position watch: keeps the on-screen map/speed readout live between scheduled
        // ticks, and doubles as a fallback SENDER only when the scheduled tick couldn't get a fix.
        if (Platform.OS !== 'web') {
          try {
            const watchSub = await Location.watchPositionAsync(
              {
                accuracy: Location.Accuracy.High,
                timeInterval: 8000,
                // 0, not a movement threshold: this watch is the fallback sender when a scheduled
                // tick gets no fix, and a parked tricycle must still be covered.
                distanceInterval: 0,
              },
              (position) => {
                if (cancelled) return;
                const { nextHeading, nextSpeedKmh } = applyFixState(position.coords);
                if (trackingMode !== 'mobile_app') return;
                // Same ownership rule as the scheduled tick: while the app is backgrounded the
                // OS task owns the cadence (the watch can still be delivering on Android), so
                // the watch must not also send.
                if (transmitterRef.current !== 'foreground') return;
                // Same gate as the scheduled tick. While the tick is healthy this claim is
                // always denied (the tick already holds the window), so the watch can never put
                // a duplicate record next to a scheduled one. Its timeInterval/distanceInterval
                // only decide when the watch *asks* to send — they have no say over the
                // scheduled update, which travels through pollOnce instead.
                claimTransmitSlotAsync().then((slot) => {
                  if (cancelled || !slot) return;
                  sendPing({
                    latitude: position.coords.latitude,
                    longitude: position.coords.longitude,
                    speed_kmh: nextSpeedKmh ?? speedKmh,
                    heading_deg: nextHeading ?? headingDeg,
                    recorded_at: new Date().toISOString(),
                  });
                });
              }
            );
            if (cancelled) {
              watchSub.remove();
            } else {
              bgEventSubscription = watchSub;
            }
          } catch (watchErr) {
            if (__DEV__) console.warn('[telemetry] watchPositionAsync fallback to active interval:', watchErr);
          }
        }
      } catch {
        // Native module unavailable or permissions denied — never crash the app
      }
    })();

    return () => {
      cancelled = true;
      if (activePollTimer) clearInterval(activePollTimer);
      bgEventSubscription?.remove();
      // Going offline, switching tracking mode, a driver change and unmount all funnel through
      // this one cleanup, so the OS registration can never outlive the state that authorised it
      // — "Offline stops background delivery" is enforced here rather than left to the task's
      // own self-heal. Harmless when nothing was started (web, or a denied permission).
      stopBackgroundUpdates();
      setTransmitter('none');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldTrackGps, trackingMode, driver?.id]);

  // Defensive fallback for when foreground/background delivery was starved — OEM battery
  // optimizers (Xiaomi/Huawei/Samsung's aggressive background-kill policies) or a driver who only
  // granted "While Using" location on iOS can go quiet despite tracking being active. This effect
  // bounds the visible gap after a resume to roughly "actual time spent backgrounded" by firing
  // one immediate catch-up ping, instead of silently waiting for the next scheduled tick — and
  // it goes through the same slot gate, so it can never write a duplicate record next to a
  // transmission that just went out.
  useEffect(() => {
    if (!shouldTrackGps || !driver) return;

    const handleAppStateChange = async (nextState: AppStateStatus) => {
      if (nextState === 'background' || nextState === 'inactive') {
        wentBackgroundAtRef.current = Date.now();
        // Hand the cadence to the OS background task: from here on pollOnce() must not transmit
        // (its timer can still fire briefly on Android) or it would write beside the task.
        setTransmitter('background');
        return;
      }

      if (nextState !== 'active') return;
      // Take the cadence back before anything below claims a slot, so the task stops being the
      // transmitter the moment the app is visible again — and make sure the background
      // registration this resume is replacing actually exists (it may never have been started:
      // startBackgroundUpdates() refuses to run while the app is backgrounded).
      setTransmitter('foreground');
      if (trackingMode === 'mobile_app') await startBackgroundUpdates();

      const wentBackgroundAt = wentBackgroundAtRef.current;
      wentBackgroundAtRef.current = null;
      if (!wentBackgroundAt) return;
      if (Date.now() - wentBackgroundAt < BACKGROUND_CATCHUP_THRESHOLD_MS) return;
      if (trackingMode !== 'mobile_app') return;

      try {
        const position = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
        const { latitude, longitude, heading, speed } = position.coords;

        setCurrentLat(latitude);
        setCurrentLng(longitude);

        const nextHeading = heading != null && heading >= 0 ? heading : headingDeg;
        const nextSpeedKmh = speed != null && speed >= 0 ? Number((speed * 3.6).toFixed(1)) : speedKmh;
        setHeadingDeg(nextHeading);
        setSpeedKmh(nextSpeedKmh);

        // Same gate as the watcher tick: if a transmission already went out inside the last
        // 15 seconds — very likely from the background task we just took the cadence back from —
        // this resume has no gap to fill and writes nothing.
        if (!(await claimTransmitSlotAsync())) return;

        sendPing({
          latitude,
          longitude,
          speed_kmh: nextSpeedKmh,
          heading_deg: nextHeading,
          recorded_at: new Date().toISOString(),
        });
      } catch {
        // No fix available on resume (permission revoked, GPS off, etc.) — the next natural
        // watcher tick picks tracking back up if/when it can; never let this crash the app.
      }
    };

    const subscription = AppState.addEventListener('change', handleAppStateChange);
    return () => subscription.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldTrackGps, driver?.id, trackingMode]);

  // Restore an in-progress ride (or a pending request already waiting) and pull real trip
  // history from the backend as soon as the driver is known. Falls back to the local demo
  // data above if the backend is unreachable, matching the rest of the auth flow.
  useEffect(() => {
    if (!driver) return;
    let cancelled = false;

    (async () => {
      // Resume an online shift instead of ending it. This used to push the app's startup default
      // (Offline) to the backend, so any relaunch, Expo reload or OS kill turned a working driver
      // Offline at once — long before the 10-minute no-telemetry rule. Now the server's session
      // is read: still online with a location in the last 10 minutes (and franchise operational)
      // -> resume Online, with the local countdown continuing from that real last fix (the
      // 10-minute threshold is preserved, never reset). Past 10 minutes -> Offline, and the
      // server is told so it matches. A failed read (no network) changes nothing on the server.
      await startupResetRef.current;
      try {
        const status = await driverApi.getOnlineStatus();
        if (cancelled) return;
        const secondsSince = status?.seconds_since_last_location;
        if (status?.effectively_online && status?.can_operate && typeof secondsSince === 'number') {
          lastSuccessfulTelemetryAtRef.current = Date.now() - secondsSince * 1000;
          autoOfflineTimeoutReachedRef.current = false;
          wasNoSignalRef.current = false;
          setIsOnlineState(true);
          setIsAvailableState(!!status.is_available);
        } else if (status?.is_online) {
          driverApi.updateOnlineStatus(false).catch(() => {});
        }
      } catch {}

      try {
        const res = await driverApi.getActiveBooking(driver.id);
        if (cancelled || !res?.booking) return;
        const booking = res.booking;
        // Only restore a genuinely ASSIGNED ride (driver_id === this driver) after an app
        // restart. When the driver has no assignment, this same endpoint's backend fallback
        // returns "the nearest pending request in your zone" as a generic thing-to-look-at —
        // that is NOT an offer routed to this driver, and must not be treated as one. Showing
        // it as `incomingBooking` was why a driver would see the same unclaimed pending request
        // (sometimes belonging to an entirely different passenger) reappear as their own
        // incoming request on every login. Actual incoming requests are already discovered
        // correctly by the dedicated getPendingRequests() poll below, which does apply the real
        // eligibility filtering — this branch was redundant with it and wrong besides.
        if (ACTIVE_RIDE_STATUSES.includes(booking.status)) {
          setActiveBooking(mapBookingRecordToIncoming(booking));
          setRideState(booking.status);
          setIsAvailableState(false);
        }
      } catch {}
    })();

    return () => {
      cancelled = true;
    };
  }, [driver?.id]);

  // Refreshes ride history periodically, not just once at login. A rating is submitted by the
  // passenger on their own separate screen, at their own pace — very often AFTER this driver's
  // history was already fetched once — so a one-time fetch would never pick it up, and with no
  // pull-to-refresh anywhere in this screen, the driver would only ever see it after force-
  // restarting the app. This mirrors the same "always replace on success, even if empty" fix
  // already applied above, just re-run periodically instead of once.
  useEffect(() => {
    if (!driver) return;
    let cancelled = false;
    let lastFetchAt = 0;

    const fetchHistory = async () => {
      lastFetchAt = Date.now();
      try {
        const res = await driverApi.getHistory(driver.id);
        if (cancelled) return;
        const rawList = res?.bookings || res?.history || [];
        const finished = rawList.filter((b: any) => b.status === 'completed' || b.status === 'cancelled');
        setHistoryList(finished.map(mapBookingRecordToHistoryItem));
      } catch {}
    };

    fetchHistory();
    const signals = listenOnPrivateChannel(`driver.${driver.id}`, (event) => {
      if (event === null || event === 'rides.changed') fetchHistory();
    });
    const interval = setInterval(() => {
      if (signals.isLive() && Date.now() - lastFetchAt < SAFETY_POLL_MS) return;
      fetchHistory();
    }, HISTORY_REFRESH_POLL_MS);
    return () => {
      cancelled = true;
      signals.stop();
      clearInterval(interval);
    };
  }, [driver?.id]);

  // Real violations, fetched from the backend — and refreshed periodically for the same reason
  // ride history is: an appeal's status changes on the TMO/admin side, at its own pace, with no
  // pull-to-refresh on this screen, so a one-time fetch would never pick up a decision made while
  // the driver already has the app open.
  const refreshViolations = async () => {
    try {
      const res = await driverApi.getViolations();
      const rawList = res?.violations || [];
      setViolations(rawList.map(mapViolationRecordToCitation));
      setViolationsError(null);
    } catch {
      setViolationsError('Could not load your violations. Check your connection and try again.');
    } finally {
      setIsLoadingViolations(false);
    }
  };

  useEffect(() => {
    if (!driver) return;
    let cancelled = false;
    let lastRunAt = 0;
    // Re-enter the loading state for this driver's own first fetch — relevant if a different
    // driver logs in without the app fully remounting, so their view doesn't briefly show the
    // previous driver's already-settled loading/error state.
    setIsLoadingViolations(true);
    setViolationsError(null);

    const run = async () => {
      if (cancelled) return;
      lastRunAt = Date.now();
      await refreshViolations();
    };

    run();
    const signals = listenOnPrivateChannel(`driver.${driver.id}`, (event) => {
      if (event === null || event === 'violations.changed') run();
    });
    const interval = setInterval(() => {
      if (signals.isLive() && Date.now() - lastRunAt < SAFETY_POLL_MS) return;
      run();
    }, HISTORY_REFRESH_POLL_MS);
    return () => {
      cancelled = true;
      signals.stop();
      clearInterval(interval);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [driver?.id]);

  const submitViolationAppeal = async (
    violationId: number,
    reason: string,
    proof?: { uri: string; name: string; type: string }
  ) => {
    const res = await driverApi.submitAppeal(violationId, reason, proof);
    if (res?.violation) {
      const updated = mapViolationRecordToCitation(res.violation);
      setViolations((prev) => prev.map((v) => (v.id === updated.id ? updated : v)));
    } else {
      // Fall back to a full refetch if the response shape is unexpected, rather than leaving
      // stale local state after a successful submission.
      await refreshViolations();
    }
  };

  // Poll for a new pending ride request whenever the driver is online, available, and idle.
  //
  // Deliberately keeps polling even once `incomingBooking` is set (unlike the old guard here,
  // which stopped the poll entirely the moment a request was shown) — that gap meant nothing ever
  // re-checked whether the request being displayed was still valid, so DriverDispatchScreen could
  // stay open indefinitely showing a booking the passenger had already cancelled, or that another
  // driver had already accepted. Uses the functional setState form specifically so `incomingBooking`
  // doesn't need to be a dependency (it's read as `prev` instead) — the effect's identity should be
  // driven by online/available/rideState/driver, not by the very state this poll maintains.
  useEffect(() => {
    const canReceiveRequests = isOnline && isAvailable && rideState === 'idle' && !activeBooking && !!driver;

    if (!canReceiveRequests || !driver) {
      // Offline, busy or signed out: no ride request in the phone's tray can be acted on.
      dismissStaleBookingRequests([]);
      setIncomingRequests([]);
      return;
    }

    let cancelled = false;
    let lastPollAt = 0;

    const poll = async () => {
      lastPollAt = Date.now();
      try {
        const res = await driverApi.getPendingRequests(driver.id);
        if (cancelled) return;
        const list: any[] = res?.requests || [];
        // The backend list is authoritative: any ride-request notification still in the tray for
        // a booking no longer offered here (taken by another driver, expired, cancelled) goes.
        dismissStaleBookingRequests(list.map((b) => b.id));

        // The whole queue, for the list the driver picks from when several requests are open.
        const receivedAt = Date.now();
        // An offer with no time left is already over: never show it.
        const live = list.filter((b) => b.offer_expires_in_seconds == null || Number(b.offer_expires_in_seconds) > 0);
        const mapped: IncomingBooking[] = live.map((b) => ({
          ...mapBookingRecordToIncoming(b, currentLat ?? undefined, currentLng ?? undefined),
          offerExpiresAtMs:
            b.offer_expires_in_seconds != null ? receivedAt + Number(b.offer_expires_in_seconds) * 1000 : undefined,
        }));
        setIncomingRequests(mapped);

        setIncomingBooking((prev) => {
          if (prev) {
            // Already showing a specific request to the driver — only check whether THAT one is
            const matching = list.find((b) => String(b.id) === String(prev.id));
            if (!matching) {
              showToast('This ride request is no longer available.', 'info');
              return null;
            }
            return {
              ...prev,
              offerExpiresInSeconds: matching.offer_expires_in_seconds != null ? Number(matching.offer_expires_in_seconds) : prev.offerExpiresInSeconds,
              dispatchRound: matching.dispatch_round != null ? Number(matching.dispatch_round) : prev.dispatchRound,
              dispatchRadiusM: matching.dispatch_radius_m != null ? Number(matching.dispatch_radius_m) : prev.dispatchRadiusM,
            };
          }
          // Nothing opened yet: a single request opens by itself, same as before. With two or
          // more the driver chooses from the list instead of being handed the first one.
          return mapped.length === 1 ? mapped[0] : null;
        });
      } catch {}
    };

    pollPendingRequestsRef.current = poll;
    poll();
    const signals = listenOnPrivateChannel(`driver.${driver.id}`, (event) => {
      if (event === null || event === 'offers.changed') poll();
    });
    const interval = setInterval(() => {
      if (signals.isLive() && Date.now() - lastPollAt < SAFETY_POLL_MS) return;
      poll();
    }, PENDING_REQUEST_POLL_MS);

    return () => {
      cancelled = true;
      pollPendingRequestsRef.current = async () => {};
      signals.stop();
      clearInterval(interval);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOnline, isAvailable, rideState, !!activeBooking, driver?.id]);

  // Poll the driver's own active booking so a passenger-initiated cancellation is discovered —
  // nothing else currently pushes that change to the driver app. Scoped to the specific booking
  // id (not the generic "what's my current assignment" lookup) so a cancelled ride is never
  // reinterpreted as "no active ride, here's a new pending one instead."
  useEffect(() => {
    if (!driver || !activeBooking || rideState === 'idle' || rideState === 'fare_collect') return;

    let cancelled = false;

    const poll = async () => {
      try {
        const res = await driverApi.getActiveBooking(driver.id, activeBooking.id);
        if (cancelled) return;
        if (res?.booking?.status === 'cancelled') {
          // Alert.alert is a documented no-op on react-native-web — this silently vanished there,
          // leaving the driver's screen reset with no explanation of why.
          showToast('The passenger cancelled this ride.', 'info');
          setActiveBooking(null);
          setRideState('idle');
          setIsAvailableState(true);
        } else if (res?.booking?.pickup_eta_mins != null && res.booking.pickup_distance_km != null) {
          // Keep "Heading to Pick-up" live with the server's road-route figure — the same one the
          // passenger sees — instead of the one-off estimate taken at accept time.
          const pickupEtaMinutes = Number(res.booking.pickup_eta_mins);
          const pickupDistanceKm = Number(res.booking.pickup_distance_km);
          setActiveBooking((prev) =>
            prev && prev.id === activeBooking.id ? { ...prev, pickupEtaMinutes, pickupDistanceKm } : prev
          );
        }
      } catch {}
    };

    const interval = setInterval(poll, PENDING_REQUEST_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [driver?.id, activeBooking?.id, rideState]);

  const setIsOnline = (online: boolean) => {
    const previousOnline = isOnline;
    const previousAvailable = isAvailable;
    setIsOnlineState(online);
    setIsAvailableState(online);
    if (online) {
      // Pick up any tracking-method change TMO made since login before tracking starts.
      refreshProfile();
      lastSuccessfulTelemetryAtRef.current = Date.now();
      wasNoSignalRef.current = false;
      autoOfflineTimeoutReachedRef.current = false;
      setTelemetryStatus('online');
      setAutoOfflineRemainingSeconds(null);
    } else {
      setTelemetryStatus('offline');
      setAutoOfflineRemainingSeconds(null);
      lastSuccessfulTelemetryAtRef.current = null;
    }
    if (driver) {
      // The backend is the authority on whether this driver may actually go online
      driverApi.updateOnlineStatus(online, online).catch((err: any) => {
        setIsOnlineState(previousOnline);
        setIsAvailableState(previousAvailable);
        setTelemetryStatus(previousOnline ? 'online' : 'offline');
        showToast(
          err?.message || 'Could not update your online status. Please check your connection and try again.',
          'info'
        );
      });
    }
  };

  const setIsAvailable = (avail: boolean) => {
    const previousAvailable = isAvailable;
    setIsAvailableState(avail);
    if (driver) {
      driverApi.updateOnlineStatus(isOnline, avail).catch((err: any) => {
        setIsAvailableState(previousAvailable);
        showToast(
          err?.message || 'Could not update your availability. Please check your connection and try again.',
          'info'
        );
      });
    }
  };

  // Server-authoritative: the backend's response decides whether this driver actually got the
  // ride, not the act of tapping Accept. Two drivers can tap Accept on the same booking; only
  // one request wins server-side, and the loser gets HTTP 409 — this must NOT be treated as a
  // generic error, and the driver must NOT be moved into the active-ride state until the backend
  // confirms the assignment.
  const acceptBooking = async () => {
    if (!incomingBooking || !driver) return;
    const requestedBooking = incomingBooking;

    try {
      const res = await driverApi.acceptBooking(requestedBooking.id, driver.id);
      const confirmed = res?.booking
        ? mapBookingRecordToIncoming(res.booking, currentLat ?? undefined, currentLng ?? undefined)
        : requestedBooking;
      setActiveBooking(confirmed);
      setIncomingBooking(null);
      // The server releases this driver's other offers; drop them here too.
      setIncomingRequests([]);
      setIsAvailableState(false);
      setRideState('accepted');
    } catch (err: any) {
      if (err?.status === 409) {
        showToast('Another driver already accepted this request.', 'info');
        setIncomingRequests((reqs) => reqs.filter((r) => String(r.id) !== String(requestedBooking.id)));
        setIncomingBooking(null);
        pollPendingRequestsRef.current().catch(() => {});
        return;
      }
      showToast(err?.message || 'Could not accept this ride. Please check your connection and try again.', 'info');
    }
  };

  // Persists the decline server-side (see driverApi.declineBooking) so getPendingRequests()
  // stops re-offering this exact request to this driver on the very next poll — previously this
  // only cleared local state, so the same booking (still 'pending' for every other driver) came
  // right back on the next 6-second tick. Fire-and-forget: the UI clears immediately either way,
  // same as before, since there's nothing for the driver to wait on here.
  const dropExpiredRequests = () => {
    const now = Date.now();
    setIncomingRequests((reqs) => reqs.filter((r) => r.offerExpiresAtMs == null || r.offerExpiresAtMs > now));
  };

  const declineBooking = (bookingId?: number | string) => {
    const id = bookingId ?? incomingBooking?.id;
    if (id != null) {
      driverApi.declineBooking(id).catch(() => {});
      setIncomingRequests((reqs) => reqs.filter((r) => String(r.id) !== String(id)));
    }
    if (bookingId == null || String(bookingId) === String(incomingBooking?.id)) {
      setIncomingBooking(null);
    }
    pollPendingRequestsRef.current().catch(() => {});
  };

  // Server-authoritative, matching acceptBooking: wait for the backend to confirm the status
  // transition before changing the local rideState. If the request fails (or the backend
  // rejects an invalid transition), the driver's screen must NOT silently move forward — it
  // stays exactly where it was, with a real error shown, instead of pretending the update
  // happened just because the button was tapped.
  const setStatusArrived = async () => {
    if (!activeBooking) return;
    try {
      await driverApi.updateStatus(activeBooking.id, 'arrived');
      setRideState('arrived');
    } catch (err: any) {
      showToast(err?.message || 'Could not update your status. Please check your connection and try again.', 'info');
    }
  };

  const setStatusInTransit = async () => {
    if (!activeBooking) return;
    try {
      await driverApi.updateStatus(activeBooking.id, 'in_transit');
      setRideState('in_transit');
    } catch (err: any) {
      showToast(err?.message || 'Could not start the ride. Please check your connection and try again.', 'info');
    }
  };

  // Server-authoritative cancellation for the pickup/en-route phase. The backend rejects this
  // once the booking is past 'accepted' (see BookingController::updateStatus), so this never
  // trusts local state alone — a rejection here (e.g. the driver tapped Arrived on another
  // device a moment earlier) leaves activeBooking/rideState untouched and surfaces a toast,
  // matching the same server-confirms-first pattern as setStatusArrived/setStatusInTransit.
  const cancelActiveBooking = async (): Promise<boolean> => {
    if (!activeBooking) return false;
    try {
      await driverApi.updateStatus(activeBooking.id, 'cancelled');
      setActiveBooking(null);
      setRideState('idle');
      setIsAvailableState(true);
      return true;
    } catch (err: any) {
      showToast(err?.message || 'Could not cancel this ride. Please check your connection and try again.', 'info');
      return false;
    }
  };

  const completeTrip = async () => {
    if (!activeBooking) return;
    const fare = activeBooking.fare;
    try {
      await driverApi.updateStatus(activeBooking.id, 'completed');
      setFareToCollect(fare);
      setRideState('fare_collect');
    } catch (err: any) {
      showToast(err?.message || 'Could not complete the ride. Please check your connection and try again.', 'info');
    }
  };

  const finishAndCollectFare = () => {
    const fare = fareToCollect ?? activeBooking?.fare ?? 45.0;
    // todayEarnings/completedTripsCount are derived from historyList (see above) — adding this
    // completed ride to it below is what updates them; there's no separate counter to bump.

    if (activeBooking) {
      const now = new Date();
      addToHistory({
        id: Date.now(),
        bookingCode: activeBooking.bookingCode,
        passengerName: activeBooking.passengerName,
        pickup: activeBooking.pickup,
        dropoff: activeBooking.dropoff,
        distanceKm: activeBooking.distanceKm,
        fare,
        passengerCount: activeBooking.passengerCount,
        farePerPassenger: activeBooking.farePerPassenger,
        date: now.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }),
        time: now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        timestamp: now.toISOString(),
        status: 'completed',
        paymentMethod: activeBooking.paymentMethod || 'cash',
      });
    }

    setActiveBooking(null);
    setFareToCollect(null);
    setRideState('idle');
    setIsAvailableState(true);
  };

  /** Saves the tracking source on the server; reverts and rethrows on failure so the caller
   * never reports a save that didn't happen. */
  return (
    <DriverShiftContext.Provider
      value={{
        isOnline,
        setIsOnline,
        telemetryStatus,
        autoOfflineRemainingSeconds,
        isAvailable,
        setIsAvailable,
        trackingMode,
        iotDeviceId,
        currentLat,
        currentLng,
        isLocatingDriver,
        locationError,
        retryLocation,
        speedKmh,
        headingDeg,
        violations,
        isLoadingViolations,
        violationsError,
        refreshViolations,
        submitViolationAppeal,
        activeSpeedWarning,
        codingWarning,
        incomingBooking,
        setIncomingBooking,
        incomingRequests,
        dropExpiredRequests,
        activeBooking,
        setActiveBooking,
        rideState,
        setRideState,
        fareToCollect,
        setFareToCollect,
        todayEarnings,
        completedTripsCount,
        totalCompletedRides,
        averageRating,
        historyList,
        acceptBooking,
        declineBooking,
        setStatusArrived,
        setStatusInTransit,
        completeTrip,
        finishAndCollectFare,
        cancelActiveBooking,
      }}
    >
      {children}
    </DriverShiftContext.Provider>
  );
}

export function useDriverShift(): DriverShiftContextType {
  const context = useContext(DriverShiftContext);
  if (!context) {
    throw new Error('useDriverShift must be used within a DriverShiftProvider');
  }
  return context;
}
