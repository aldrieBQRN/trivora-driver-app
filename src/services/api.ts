import { Platform } from 'react-native';
import Constants from 'expo-constants';
import { DriverProfile, IncomingBooking, ViolationCitation, QrSession, QrSessionPassenger, ManualRide, ManualRideQuote, DriverGcashQrStatus, PaymentStatus, DriverQrCodeData, NearbyPlace, AppNotificationItem } from '../types';

function getDefaultApiBaseUrl(): string {
  const envUrl = process.env.EXPO_PUBLIC_API_URL?.trim().replace(/\/+$/, '');
  const isPlaceholder = Boolean(envUrl && envUrl.includes('your-ngrok-url'));

  // Explicit override from .env takes priority on all platforms (web and mobile)
  if (envUrl && !isPlaceholder) {
    return envUrl;
  }

  // Web fallback when EXPO_PUBLIC_API_URL is not set
  if (Platform.OS === 'web') {
    if (typeof window !== 'undefined' && window.location) {
      const hostname = window.location.hostname;
      if (hostname && hostname !== 'localhost' && hostname !== '127.0.0.1') {
        return `http://${hostname}:8000/api/v1`;
      }
    }
    return 'http://localhost:8000/api/v1';
  }

  // In Expo Go on physical device connected via LAN (not --tunnel), hostUri holds the
  // development machine's LAN IP.
  const hostUri =
    Constants.expoConfig?.hostUri ||
    (Constants as any).manifest2?.extra?.expoGo?.debuggerHost ||
    (Constants as any).manifest?.debuggerHost;

  if (hostUri) {
    const ip = hostUri.split(':')[0];
    if (ip && ip !== 'localhost' && ip !== '127.0.0.1') {
      return `http://${ip}:8000/api/v1`;
    }
  }

  // Standalone app / physical device fallback: default to the live production backend
  if (!__DEV__) {
    return 'https://trivora-nasugbu.tech/api/v1';
  }

  // Fallback for Android emulator connecting to host PC
  if (Platform.OS === 'android') {
    return 'http://10.0.2.2:8000/api/v1';
  }

  return 'http://localhost:8000/api/v1';
}

let API_BASE_URL = getDefaultApiBaseUrl();

// Dev-only: makes a wrong/unreachable base URL (e.g. still resolving to localhost on a physical
// device, or a stale LAN IP after the PC switched networks) visible in the Metro console instead
// of silently failing every request with no trace — this exact class of bug is why GPS telemetry
// can look "sent" from the UI but never reach the backend.
if (__DEV__) {
  console.log(`[api] Resolved API_BASE_URL: ${API_BASE_URL}`);
}

export function setApiBaseUrl(url: string) {
  API_BASE_URL = url;
}

export function getApiBaseUrl(): string {
  return API_BASE_URL;
}

let authToken: string | null = null;

type UnauthorizedHandler = () => void;
let unauthorizedHandler: UnauthorizedHandler | null = null;

export function setAuthToken(token: string | null) {
  authToken = token;
}

export function getAuthToken(): string | null {
  return authToken;
}

export function setOnUnauthorized(handler: UnauthorizedHandler | null) {
  unauthorizedHandler = handler;
}

/** Upper bound on any single API request. Long enough for a slow routing-backed quote, short
 * enough that a stalled connection surfaces as a retryable timeout instead of a hang. */
const REQUEST_TIMEOUT_MS = 15000;

async function request<T = any>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const url = `${API_BASE_URL}${endpoint}`;
  // FormData bodies (appeal proof upload) must NOT get a manual Content-Type — fetch/RN needs to
  // set 'multipart/form-data; boundary=...' itself, which only happens when the header is absent.
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  const headers: Record<string, string> = {
    ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
    Accept: 'application/json',
    // ngrok's free tunnel answers browser GETs with its own warning page unless this is sent;
    // only the web preview needs it, and any other server ignores it.
    'ngrok-skip-browser-warning': 'true',
    ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    ...(options.headers as Record<string, string>),
  };

  // Compose a caller signal (e.g. AbortController on a superseded quote) with our own timeout so
  // a user-triggered cancellation and a timeout stay distinguishable to the caller.
  const callerSignal = options.signal ?? undefined;
  const controller = new AbortController();
  let callerAborted = callerSignal?.aborted ?? false;
  let timedOut = false;

  const onCallerAbort = () => {
    callerAborted = true;
    controller.abort();
  };
  if (callerSignal && !callerSignal.aborted) {
    callerSignal.addEventListener('abort', onCallerAbort);
  } else if (callerSignal?.aborted) {
    controller.abort();
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(url, { ...options, headers, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      const timeoutError = new Error('Trivora took too long to respond.') as any;
      timeoutError.name = 'TimeoutError';
      timeoutError.code = 'timeout';
      throw timeoutError;
    }
    if (callerAborted) {
      const abortError = new Error('Request aborted.') as any;
      abortError.name = 'AbortError';
      throw abortError;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    if (
      response.status === 401 &&
      !endpoint.includes('/login') &&
      !endpoint.includes('/logout') &&
      unauthorizedHandler
    ) {
      unauthorizedHandler();
    }
    const errorMsg = (data && data.message) || `HTTP Error ${response.status}`;
    const err = new Error(errorMsg) as any;
    err.data = data;
    err.status = response.status;
    throw err;
  }

  return data as T;
}

/**
 * Appends a locally-picked file to a FormData body. On native, RN's networking layer
 * understands the `{uri, name, type}` object shape directly. On web, it does not — an
 * expo-image-picker asset's `uri` there is a blob:/data: URL, and appending that object as-is
 * produces no real file part at all (the backend's `image` validation then fails outright, even
 * for a genuinely valid picture), so it must be fetched into a real Blob first.
 */
async function appendFileToFormData(
  form: FormData,
  fieldName: string,
  file: { uri: string; name: string; type: string }
): Promise<void> {
  if (Platform.OS === 'web') {
    const response = await fetch(file.uri);
    const blob = await response.blob();
    form.append(fieldName, blob, file.name);
  } else {
    form.append(fieldName, { uri: file.uri, name: file.name, type: file.type } as any);
  }
}

export const driverApi = {
  /** Step 1 of registration — the franchise permit number is the ONLY verification input
   * (no date of birth, no name). The response carries the franchise's registered people for
   * the user to select which one this account belongs to. */
  verifyEligibility: async (franchiseNumber: string) => {
    return request('/driver/verify-eligibility', {
      method: 'POST',
      body: JSON.stringify({
        franchise_number: franchiseNumber,
      }),
    });
  },

  /** Registration, new account only: emails a 6-digit code to the selected person's email ON
   * FILE (409 ACCOUNT_EXISTS when that person already has an account — they sign in instead). */
  sendRegistrationCode: async (franchiseNumber: string, personType: 'owner' | 'driver') => {
    return request('/driver/register/send-code', {
      method: 'POST',
      body: JSON.stringify({ franchise_number: franchiseNumber, person_type: personType }),
    });
  },

  /** Registration, new account only: franchise + person + emailed code + password. */
  register: async (payload: any) => {
    return request('/driver/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  /** Signed in: adds a verified franchise's tricycle to this account (person already had one). */
  linkFranchise: async (franchiseNumber: string, personType: 'owner' | 'driver') => {
    return request('/driver/link-franchise', {
      method: 'POST',
      body: JSON.stringify({ franchise_number: franchiseNumber, person_type: personType }),
    });
  },

  /** Chooses which of the account's tricycles is driven this shift (only while Offline). */
  selectTricycle: async (tricycleId: number) => {
    return request('/driver/tricycles/select', {
      method: 'POST',
      body: JSON.stringify({ tricycle_id: tricycleId }),
    });
  },

  /** Driver login — email-only: the account's email + password. */
  login: async (email: string, password: string) => {
    return request('/driver/login', {
      method: 'POST',
      body: JSON.stringify({ login: email, password }),
    });
  },

  /** Forgot password: emails a 6-digit code to a registered address (422 with a message if the
   * email isn't registered, has no deliverable address, or a code was sent under a minute ago). */
  forgotPassword: async (email: string) => {
    return request('/driver/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
  },

  verifyResetCode: async (email: string, otp: string) => {
    return request('/driver/forgot-password/verify', {
      method: 'POST',
      body: JSON.stringify({ email, otp }),
    });
  },

  resetPassword: async (email: string, otp: string, password: string) => {
    return request('/driver/forgot-password/reset', {
      method: 'POST',
      body: JSON.stringify({ email, otp, password, password_confirmation: password }),
    });
  },

  /** Validates the current token and returns the driver's latest profile — used to restore a
   * session after a cold start (app relaunch/reload) instead of forcing a fresh login. */
  me: async () => {
    return request('/driver/me');
  },

  getPendingRequests: async (driverId: number | string) => {
    return request(`/driver/bookings/pending?driver_id=${driverId}`);
  },

  acceptBooking: async (bookingId: number | string, driverId: number | string) => {
    return request(`/driver/bookings/${bookingId}/accept`, {
      method: 'POST',
      body: JSON.stringify({ driver_id: driverId }),
    });
  },

  /** Records this driver's decline server-side (see BookingController::declineBooking) so
   * getPendingRequests() stops re-offering the same request to them — the booking itself is
   * untouched and stays visible to every other eligible driver in the zone. */
  declineBooking: async (bookingId: number | string) => {
    return request(`/driver/bookings/${bookingId}/decline`, { method: 'POST' });
  },

  updateStatus: async (bookingId: number | string, status: string, reason: string | null = null) => {
    return request(`/driver/bookings/${bookingId}/status`, {
      method: 'POST',
      body: JSON.stringify({ status, cancellation_reason: reason }),
    });
  },

  getActiveBooking: async (driverId: number | string, bookingId?: number | string) => {
    // A bookingId bypasses the "what's my current assignment" branching entirely and looks up
    // that specific booking directly (same backend codepath the passenger app already uses) —
    // needed to check on the driver's OWN active ride's status without it being reinterpreted
    // as "find me a new one" once the original booking is no longer in an active status
    // (e.g. right after the passenger cancels it).
    const params = new URLSearchParams({ driver_id: String(driverId) });
    if (bookingId) params.append('booking_id', String(bookingId));
    return request(`/driver/bookings/active?${params.toString()}`);
  },

  getHistory: async (driverId: number | string) => {
    return request(`/driver/bookings/history?driver_id=${driverId}`);
  },

  /** Server's view of this driver's online session — used on app start to resume an online shift. */
  getOnlineStatus: async () => {
    return request('/driver/status');
  },

  updateOnlineStatus: async (isOnline: boolean, isAvailable?: boolean) => {
    return request('/driver/status', {
      method: 'POST',
      body: JSON.stringify({ is_online: isOnline, is_available: isAvailable ?? null }),
    });
  },

  logout: async () => {
    return request('/driver/logout', { method: 'POST' });
  },

  // In-app notifications (AppNotificationController) — always this account's own, for this app.
  getNotifications: async (page = 1) => {
    return request(`/driver/notifications?page=${page}`);
  },

  getUnreadNotificationCount: async (): Promise<{ unread_count: number }> => {
    return request('/driver/notifications/unread-count');
  },

  markNotificationRead: async (id: string) => {
    return request(`/driver/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' });
  },

  markAllNotificationsRead: async () => {
    return request('/driver/notifications/read-all', { method: 'POST' });
  },

  /** Registers this device's Expo push token for the signed-in account (idempotent). The server
   * removes it again when this session logs out. */
  registerPushToken: async (token: string, platform: string) => {
    return request('/driver/push-token', {
      method: 'POST',
      body: JSON.stringify({ token, platform }),
    });
  },

  // Appends to the tricycle_locations violation-detection log AND updates the driver's own
  // current_lat/current_lng (DriverTelematicsController::store does both in one request as of
  // the GPS-interval retune), so this single call is now what the Passenger app's active-booking
  // polling reads too — the shift watcher sends GPS through this endpoint only.
  sendTelematics: async (telemetry: any) => {
    return request('/driver/telematics', {
      method: 'POST',
      body: JSON.stringify(telemetry),
    });
  },

  // Flushes up to 100 pings queued while offline in one request (DriverTelematicsController::
  // batchStore). Used by the shift watcher and the background task to catch up after failed sends.
  sendTelematicsBatch: async (pings: any[]) => {
    return request('/driver/telematics/batch', {
      method: 'POST',
      body: JSON.stringify({ pings }),
    });
  },

  // Removed: the legacy /driver/location endpoint (BookingController::updateDriverLocation) was
  // deleted — sendTelematics covers current_lat/current_lng in the same request as the GPS ping.

  getViolations: async () => {
    return request('/driver/violations');
  },

  /** `proof` is a local file URI (from the image picker/camera) — omit it to submit without evidence. */
  submitAppeal: async (violationId: number, reason: string, proof?: { uri: string; name: string; type: string }) => {
    const form = new FormData();
    form.append('reason', reason);
    if (proof) {
      await appendFileToFormData(form, 'proof', proof);
    }
    return request(`/driver/violations/${violationId}/appeal`, {
      method: 'POST',
      body: form,
    });
  },

  /** `photo` is a local file URI from the image picker/camera. Replaces any existing photo. */
  uploadProfilePhoto: async (photo: { uri: string; name: string; type: string }) => {
    const form = new FormData();
    await appendFileToFormData(form, 'photo', photo);
    return request('/driver/profile-photo', {
      method: 'POST',
      body: form,
    });
  },

  removeProfilePhoto: async () => {
    return request('/driver/profile-photo', { method: 'DELETE' });
  },

  // --- QR Ride / Walk-in Ride — the driver's own session only; every rule (ownership, franchise,
  // ride state, the real GPS drop-off position) is enforced server-side. {booking} is the
  // booking_code, never a database id. ---

  qrSessionActive: async (): Promise<{ ride: QrSession | null }> => {
    return request('/driver/qr-session/active');
  },

  qrSessionStart: async (): Promise<{ message: string; ride: QrSession }> => {
    return request('/driver/qr-session/start', { method: 'POST' });
  },

  qrDropOff: async (bookingCode: string): Promise<{ message: string; booking: QrSessionPassenger; ride: QrSession }> => {
    return request(`/driver/qr-session/passengers/${encodeURIComponent(bookingCode)}/drop-off`, { method: 'POST' });
  },

  qrRemovePassenger: async (bookingCode: string): Promise<{ message: string; booking: QrSessionPassenger; ride: QrSession }> => {
    return request(`/driver/qr-session/passengers/${encodeURIComponent(bookingCode)}/remove`, { method: 'POST' });
  },

  qrSessionEnd: async (): Promise<{ message: string; ride: QrSession }> => {
    return request('/driver/qr-session/end', { method: 'POST' });
  },

  getDriverQrCode: async (): Promise<DriverQrCodeData> => {
    return request<DriverQrCodeData>('/driver/qr-code');
  },

  /** Sets the passenger capacity of the driver's own assigned tricycle (server resolves the
   * tricycle from the authenticated driver; the QR token is never changed). */
  updateQrCapacity: async (capacity: number): Promise<{ message: string; passenger_capacity: number }> => {
    return request('/driver/qr-code/capacity', {
      method: 'POST',
      body: JSON.stringify({ passenger_capacity: capacity }),
    });
  },

  // --- Manual Ride — a trip the driver records for a walk-in passenger with no app. The server
  // sets the pick-up (the driver's own fresh GPS), distance and fare; the app sends only the
  // destination and party size, then the signed quote exactly as returned. {booking} is the code. ---

  manualRideQuote: async (
    payload: {
      party_size: number;
      dropoff_name: string;
      dropoff_lat: number;
      dropoff_lng: number;
    },
    options?: { signal?: AbortSignal }
  ): Promise<ManualRideQuote> => {
    return request('/driver/manual-ride/quote', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal: options?.signal,
    });
  },

  /** Adds the walk-in passenger to the tricycle's one open ride session (created if none). Retry-safe per quote. */
  manualRideAdd: async (quote: string, passengerName: string, paymentMethod?: string, passengerContact?: string, pickupName?: string): Promise<{ message: string; booking: ManualRide; ride: QrSession }> => {
    return request('/driver/manual-ride/add', {
      method: 'POST',
      body: JSON.stringify({
        quote,
        passenger_name: passengerName || null,
        passenger_contact: passengerContact || null,
        pickup_name: pickupName || null,
        payment_method: paymentMethod || 'cash',
      }),
    });
  },

  manualRideActive: async (): Promise<{ ride: ManualRide | null }> => {
    return request('/driver/manual-ride/active');
  },

  manualRideComplete: async (bookingCode: string): Promise<{ message: string; ride: ManualRide }> => {
    return request(`/driver/manual-ride/${encodeURIComponent(bookingCode)}/complete`, { method: 'POST' });
  },

  manualRideCancel: async (bookingCode: string, reason?: string): Promise<{ message: string; ride: ManualRide }> => {
    return request(`/driver/manual-ride/${encodeURIComponent(bookingCode)}/cancel`, {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    });
  },

  // --- Driver GCash QR Management ---
  getGcashQr: async (): Promise<DriverGcashQrStatus> => {
    return request('/driver/gcash-qr');
  },

  uploadGcashQr: async (
    qrFile?: { uri: string; name: string; type: string } | null,
    gcashName?: string,
    gcashNumber?: string
  ): Promise<{ message: string; driver: DriverGcashQrStatus }> => {
    const form = new FormData();
    if (qrFile) {
      await appendFileToFormData(form, 'qr_image', qrFile);
    }
    if (gcashName !== undefined) {
      form.append('gcash_name', gcashName);
    }
    if (gcashNumber !== undefined) {
      form.append('gcash_number', gcashNumber);
    }
    return request('/driver/gcash-qr', {
      method: 'POST',
      body: form,
    });
  },

  removeGcashQr: async (): Promise<{ message: string }> => {
    return request('/driver/gcash-qr', { method: 'DELETE' });
  },

  // --- Booking Payment Settlements ---
  confirmCashPayment: async (
    bookingId: number | string,
    amountReceived: number
  ): Promise<{ message: string; booking: any }> => {
    return request(`/driver/bookings/${encodeURIComponent(String(bookingId))}/payment/confirm-cash`, {
      method: 'POST',
      body: JSON.stringify({ amount_received: amountReceived }),
    });
  },

  confirmGcashPayment: async (
    bookingId: number | string,
    referenceNumber: string
  ): Promise<{ message: string; booking: any }> => {
    return request(`/driver/bookings/${encodeURIComponent(String(bookingId))}/payment/confirm-gcash`, {
      method: 'POST',
      body: JSON.stringify({ reference_number: referenceNumber }),
    });
  },

  recordManualGcashPayment: async (
    bookingId: number | string,
    referenceNumber: string
  ): Promise<{ message: string; booking: any }> => {
    return request(`/driver/bookings/${encodeURIComponent(String(bookingId))}/payment/manual-gcash`, {
      method: 'POST',
      body: JSON.stringify({ reference_number: referenceNumber }),
    });
  },
};

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Maps a raw Eloquent Booking record (from GET /driver/bookings/pending or /active) into the app's IncomingBooking shape. */
export function mapBookingRecordToIncoming(
  raw: any,
  driverLat?: number,
  driverLng?: number
): IncomingBooking {
  const passenger = raw.passenger || {};
  const passengerUser = passenger.user || {};

  let pickupDistanceKm: number | undefined;
  let pickupEtaMinutes: number | undefined;
  if (raw.pickup_eta_mins != null && raw.pickup_distance_km != null) {
    // Server road-route figure (accepted rides) — the same one the Passenger app shows.
    pickupDistanceKm = Number(raw.pickup_distance_km);
    pickupEtaMinutes = Number(raw.pickup_eta_mins);
  } else if (driverLat != null && driverLng != null && raw.pickup_lat != null && raw.pickup_lng != null) {
    pickupDistanceKm = Number(
      haversineKm(driverLat, driverLng, Number(raw.pickup_lat), Number(raw.pickup_lng)).toFixed(1)
    );
    pickupEtaMinutes = Math.max(1, Math.round((pickupDistanceKm / 20) * 60));
  }

  return {
    id: raw.id,
    bookingCode: raw.booking_code,
    passengerName: passengerUser.name || 'Passenger',
    passengerAvatarUrl: passengerUser.profile_photo_url || undefined,
    passengerMobile: passenger.mobile_number || '',
    passengerTrips: passenger.total_rides ?? 0,
    pickup: raw.pickup_name,
    dropoff: raw.dropoff_name,
    pickupLat: raw.pickup_lat != null ? Number(raw.pickup_lat) : undefined,
    pickupLng: raw.pickup_lng != null ? Number(raw.pickup_lng) : undefined,
    dropoffLat: raw.dropoff_lat != null ? Number(raw.dropoff_lat) : undefined,
    dropoffLng: raw.dropoff_lng != null ? Number(raw.dropoff_lng) : undefined,
    pickupDistanceKm,
    pickupEtaMinutes,
    distanceKm: Number(raw.distance_km ?? 0),
    fare: Number(raw.fare_amount ?? 0),
    passengerCount: Number(raw.passenger_count ?? 1),
    farePerPassenger: Number(raw.fare_per_passenger ?? raw.fare_amount ?? 0),
    todaZoneName: raw.toda_zone?.name || 'General Service',
    rating: Number(passenger.rating ?? 5.0),
    paymentMethod: raw.payment_method === 'gcash' ? 'gcash' : 'cash',
    paymentStatus: (raw.payment_status as PaymentStatus) || 'unpaid',
    paymentReference: raw.payment_reference || null,
    paymentAmountReceived: raw.payment_amount_received != null ? Number(raw.payment_amount_received) : null,
    paymentChangeAmount: raw.payment_change_amount != null ? Number(raw.payment_change_amount) : null,
    paidAt: raw.paid_at || null,
    passengerNotes: raw.passenger_notes || null,
    dispatchedAt: raw.dispatched_at || null,
    offerExpiresInSeconds: raw.offer_expires_in_seconds != null ? Number(raw.offer_expires_in_seconds) : null,
    dispatchRound: raw.dispatch_round != null ? Number(raw.dispatch_round) : undefined,
    dispatchRadiusM: raw.dispatch_radius_m != null ? Number(raw.dispatch_radius_m) : undefined,
  };
}

/** Maps a raw completed/cancelled Booking record (from GET /driver/bookings/history) into the app's RideHistoryItem shape. */
export function mapBookingRecordToHistoryItem(raw: any) {
  const passengerUser = raw.passenger?.user || {};
  const completedAt = raw.completed_at || raw.cancelled_at || raw.requested_at;
  const dateObj = completedAt ? new Date(completedAt) : new Date();

  return {
    id: raw.id,
    bookingCode: raw.booking_code,
    // A Manual Ride has no passenger account: the name the driver recorded, if the walk-in gave one.
    passengerName: raw.booking_type === 'manual' ? raw.walk_in_name || 'Walk-in passenger' : passengerUser.name || 'Passenger',
    // The number a walk-in chose to give (Manual Ride only), for something left behind.
    passengerContact: raw.booking_type === 'manual' ? raw.walk_in_contact || null : null,
    passengerAvatarUrl: passengerUser.profile_photo_url || undefined,
    pickup: raw.pickup_name,
    dropoff: raw.dropoff_name,
    pickupLat: raw.pickup_lat != null ? Number(raw.pickup_lat) : undefined,
    pickupLng: raw.pickup_lng != null ? Number(raw.pickup_lng) : undefined,
    dropoffLat: raw.dropoff_lat != null ? Number(raw.dropoff_lat) : undefined,
    dropoffLng: raw.dropoff_lng != null ? Number(raw.dropoff_lng) : undefined,
    distanceKm: Number(raw.distance_km ?? 0),
    durationMinutes: raw.estimated_duration_mins != null ? Number(raw.estimated_duration_mins) : undefined,
    fare: Number(raw.fare_amount ?? 0),
    passengerCount: Number(raw.passenger_count ?? 1),
    farePerPassenger: Number(raw.fare_per_passenger ?? raw.fare_amount ?? 0),
    isManual: raw.booking_type === 'manual',
    date: dateObj.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }),
    time: dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    timestamp: dateObj.toISOString(),
    status: (raw.status === 'completed' ? 'completed' : 'cancelled') as 'completed' | 'cancelled',
    paymentMethod: (raw.payment_method === 'gcash' ? 'gcash' : 'cash') as 'cash' | 'gcash',
    paymentStatus: raw.payment_status || undefined,
    paymentReference: raw.payment_reference || null,
    rating: raw.rating?.score != null ? Number(raw.rating.score) : null,
    ratingComment: raw.rating?.comment || null,
    ratingFeedbackTags: Array.isArray(raw.rating?.feedback_tags) ? raw.rating.feedback_tags : undefined,
    isWalkIn: raw.booking_type === 'qr_walkin',
  };
}

/** Maps a raw driver login/register API response into the app's DriverProfile shape. */
export function mapAuthResponseToDriverProfile(res: any, fallbackEmail?: string): DriverProfile {
  const rawDriver = res.driver || {};
  const operator = res.operator || {};
  const tricycle = res.tricycle || {};
  const franchise = res.franchise || {};
  // The person this account drives as (owner or separate driver), read live from the web record.
  const person = res.person || null;

  return {
    id: rawDriver.id ?? res.user?.id ?? Date.now(),
    name: person?.full_name || res.user?.name || operator.full_name || 'Driver',
    email: res.user?.email || fallbackEmail || '',
    mobile: person?.mobile_number || rawDriver.mobile_number || undefined,
    licenseNumber: person ? person.license_number || '' : operator.license_number || '',
    todaZone: {
      id: 0,
      code: '',
      name: operator.toda_zone || tricycle.toda_zone || 'General Service',
      terminal: '',
      badgeColor: '#1B3A69',
      centerLat: 0,
      centerLng: 0,
      coverageKm: 3.0,
      baseFare: 20.0,
      perKmRate: 5.0,
    },
    tricycle: {
      id: tricycle.id ?? 0,
      plateNumber: tricycle.plate_number || 'N/A',
      codingNumber: tricycle.coding_scheme_number || tricycle.body_number || 'N/A',
      model: tricycle.make_model || `${tricycle.make || ''} ${tricycle.model || ''}`.trim() || 'N/A',
      iotDeviceId: tricycle.iot_device_id || undefined,
      activeTrackingMode: tricycle.active_tracking_mode === 'iot_device' ? 'iot_device' : 'mobile_app',
      unitCode: tricycle.unit_code || (tricycle.id ? `TRV-${String(tricycle.id).padStart(3, '0')}` : 'N/A'),
      stickerNumber: tricycle.sticker_number || tricycle.coding_scheme_number || null,
      passengerCapacity: tricycle.passenger_capacity ?? null,
      codingStatus: res.coding_status || tricycle.coding_status || null,
    },
    rating: Number(rawDriver.rating ?? 5.0),
    totalTrips: Number(rawDriver.total_trips ?? 0),
    todayEarnings: Number(rawDriver.today_earnings ?? 0),
    avatarUrl: res.user?.profile_photo_url || undefined,
    codingStatus: res.coding_status || tricycle.coding_status || null,
    franchiseStatus: franchise.status === 'suspended' || franchise.status === 'revoked' ? franchise.status : 'active',
    franchiseStatusReason: franchise.status_reason ?? null,
    franchiseStatusChangedAt: franchise.status_changed_at ?? null,
    tricycles: Array.isArray(res.tricycles) ? res.tricycles : [],
  };
}

/** Maps a raw violation record (from GET /driver/violations) into the app's ViolationCitation
 * shape — driver_status/driver_status_label/can_appeal are computed server-side (see
 * DriverViolationController::driverFacingStatus), this just converts snake_case to camelCase. */
/** "Just now" / "5m ago" / "3h ago" / "2d ago" / "Oct 2" for a notification's timestamp. */
export function notificationTimeLabel(iso: string | null): string {
  if (!iso) return '';
  const at = new Date(iso);
  const seconds = Math.max(0, Math.floor((Date.now() - at.getTime()) / 1000));
  if (seconds < 60) return 'Just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)}d ago`;
  return at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function mapNotificationRecord(raw: any): AppNotificationItem {
  return {
    id: String(raw.id),
    event: raw.event ?? null,
    title: raw.title || '',
    message: raw.message || '',
    recordType: raw.record_type ?? null,
    recordId: raw.record_id ?? null,
    read: !!raw.read,
    createdAt: raw.created_at ?? null,
    time: notificationTimeLabel(raw.created_at ?? null),
  };
}

export function mapViolationRecordToCitation(raw: any): ViolationCitation {
  const detectedAt = raw.detected_at ? new Date(raw.detected_at) : null;
  const isResolved = raw.driver_status === 'resolved';

  return {
    id: raw.id,
    citationNo: raw.citation_no,
    type: raw.violation_type || raw.title,
    title: raw.title,
    description: raw.description || 'No additional details recorded.',
    fine: Number(raw.fine_amount ?? 0),
    date: detectedAt
      ? detectedAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) +
        ' • ' +
        detectedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : 'N/A',
    detectedAt: raw.detected_at || null,
    status: isResolved ? 'resolved' : 'pending',
    driverStatus: raw.driver_status,
    driverStatusLabel: raw.driver_status_label,
    canAppeal: !!raw.can_appeal,
    location: raw.location ? { latitude: Number(raw.location.latitude), longitude: Number(raw.location.longitude) } : null,
    appeal: raw.appeal
      ? {
          id: raw.appeal.id,
          reason: raw.appeal.reason,
          evidenceUrl: raw.appeal.evidence_url || null,
          status: raw.appeal.status,
          submittedAt: raw.appeal.submitted_at || null,
          reviewedAt: raw.appeal.reviewed_at || null,
          reviewNotes: raw.appeal.review_notes || null,
        }
      : null,
  };
}

export interface NearbyPlacesResponse {
  status: string;
  data: NearbyPlace[];
  meta?: {
    center?: { latitude: number; longitude: number };
    radius?: number;
    category?: string;
    attribution?: string;
  };
}

export async function fetchNearbyPlaces(params: {
  latitude: number;
  longitude: number;
  radius?: number;
  category?: string;
}): Promise<NearbyPlace[]> {
  try {
    const qs = new URLSearchParams({
      latitude: params.latitude.toString(),
      longitude: params.longitude.toString(),
      radius: (params.radius || 2000).toString(),
      category: params.category || 'all',
    });
    const res = await request<NearbyPlacesResponse>(`/places/nearby?${qs.toString()}`);
    return res && Array.isArray(res.data) ? res.data : [];
  } catch (err) {
    console.warn('[NearbyPlaces] Failed to fetch nearby places:', err);
    return [];
  }
}
