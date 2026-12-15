import React, { useState, useEffect, useRef } from 'react';
import { View, StyleSheet, Platform, ActivityIndicator } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { StatusBar } from 'expo-status-bar';
import * as Updates from 'expo-updates';
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { DriverAuthProvider, useDriverAuth } from './src/context/DriverAuthContext';
import { DriverShiftProvider, useDriverShift } from './src/context/DriverShiftContext';
import { QrSessionProvider, useQrSession } from './src/context/QrSessionContext';
import { ManualRideProvider, useManualRide } from './src/context/ManualRideContext';
import { NetworkProvider } from './src/context/NetworkContext';
import { DriverNotificationsProvider, useDriverNotifications } from './src/context/DriverNotificationsContext';
import NotificationsModal from './src/components/NotificationsModal';
import { ToastProvider } from './src/components/Toast';
import OfflineBanner from './src/components/OfflineBanner';
import ErrorBoundary from './src/components/ErrorBoundary';
import { COLORS } from './src/constants/theme';

const DRIVER_ONBOARDING_STORAGE_KEY = '@trivora_driver_onboarding_done';

// Auth flow screens
import DriverOnboardingScreen from './src/screens/DriverOnboardingScreen';
import DriverAuthScreen from './src/screens/DriverAuthScreen';
import DriverForgotPasswordScreen from './src/screens/DriverForgotPasswordScreen';
import DriverFranchiseVerificationScreen from './src/screens/DriverFranchiseVerificationScreen';
import DriverRegistrationScreen from './src/screens/DriverRegistrationScreen';
import DriverSetPasswordScreen from './src/screens/DriverSetPasswordScreen';
import DriverSelectTricycleScreen from './src/screens/DriverSelectTricycleScreen';

// Main app screens
import DriverDashboardScreen from './src/screens/DriverDashboardScreen';
import DriverDispatchScreen from './src/screens/DriverDispatchScreen';
import DriverEnRoutePickupScreen from './src/screens/DriverEnRoutePickupScreen';
import DriverInTransitScreen from './src/screens/DriverInTransitScreen';
import DriverFareCollectScreen from './src/screens/DriverFareCollectScreen';
import DriverEarningsScreen from './src/screens/DriverEarningsScreen';
import ViolationsHistoryScreen from './src/screens/ViolationsHistoryScreen';
import RideHistoryScreen from './src/screens/RideHistoryScreen';
import DriverProfileScreen from './src/screens/DriverProfileScreen';
import TelematicsSettingsScreen from './src/screens/TelematicsSettingsScreen';
import DriverQrCodeScreen from './src/screens/DriverQrCodeScreen';
import DriverGcashQrScreen from './src/screens/DriverGcashQrScreen';
import DriverQrSessionScreen from './src/screens/DriverQrSessionScreen';
import DriverManualRideScreen from './src/screens/DriverManualRideScreen';

import { Home, History, ShieldAlert, Wallet, User } from 'lucide-react-native';
import CurvedTabBar, { CurvedTab } from './src/components/CurvedTabBar';
import { registerWebFonts } from './src/utils/webFonts';
import { PendingAccountInfo } from './src/types';

// Web: load the app font in the browser (native builds bundle it via app.json).
registerWebFonts();

type AuthScreenKey = 'splash' | 'login' | 'forgot_password' | 'verify' | 'register' | 'set_password';
type PrimaryTab = 'home' | 'trips' | 'violations' | 'earnings' | 'profile';

const PRIMARY_TABS: CurvedTab<PrimaryTab>[] = [
  { key: 'home', label: 'Home', icon: Home },
  { key: 'trips', label: 'Rides', icon: History },
  { key: 'violations', label: 'Violations', icon: ShieldAlert },
  { key: 'earnings', label: 'Earnings', icon: Wallet },
  { key: 'profile', label: 'Profile', icon: User },
];
type PushedScreen = 'tracking_settings' | 'qr_code' | 'gcash_settings' | 'select_tricycle' | null;

function DriverAppNavigator() {
  const { isAuthenticated, isRestoring, needsTricycleSelection, finishTricycleSelection } = useDriverAuth();
  const { rideState, incomingBooking, incomingRequests, setRideState, setIncomingBooking, setActiveBooking } = useDriverShift();
  // Several open ride requests show as a list on the request screen even before one is opened.
  const hasRideRequest = !!incomingBooking || incomingRequests.length > 0;
  const { session: qrSession } = useQrSession();
  // Manual Ride (walk-in passenger without the app): its screen opens from Home or on resume.
  const { isOpen: isManualRideVisible, ride: manualRide } = useManualRide();
  const { isCenterOpen, openCenter, closeCenter, pendingTarget, clearPendingTarget } = useDriverNotifications();
  const insets = useSafeAreaInsets();

  // Walk-in (Scan to Ride) session screen: opens by itself when the first passenger joins; the
  // driver can step back to Home (e.g. to go offline) and reopen it from there.
  const [isQrSessionOpen, setIsQrSessionOpen] = useState(true);
  const hasQrSession = !!qrSession;
  useEffect(() => {
    if (hasQrSession) setIsQrSessionOpen(true);
  }, [hasQrSession]);
  const isQrSessionVisible = hasQrSession && isQrSessionOpen;
  // Leaving Manual Ride (walk-in added, or backed out) lands on the ride session if one is open.
  useEffect(() => {
    if (!isManualRideVisible && hasQrSession) setIsQrSessionOpen(true);
  }, [isManualRideVisible]);

  const [authScreen, setAuthScreen] = useState<AuthScreenKey>('splash');
  const [activeTab, setActiveTab] = useState<PrimaryTab>('home');
  const [pushedScreen, setPushedScreen] = useState<PushedScreen>(null);
  // Collected on the registration flow's "Account Info" step, carried to the separate "Create
  // Password" step — and kept here (rather than inside either screen) so navigating back from
  // Create Password to Account Info doesn't lose what was already entered.
  const [pendingAccountInfo, setPendingAccountInfo] = useState<PendingAccountInfo | null>(null);
  // A tapped violation notification opens that violation's detail inside the Violations tab.
  const [focusViolationId, setFocusViolationId] = useState<number | null>(null);

  // Track previous authentication state to detect logout vs initial load
  const wasAuthenticatedRef = useRef(false);

  // Restore onboarding completion flag from storage on launch
  useEffect(() => {
    AsyncStorage.getItem(DRIVER_ONBOARDING_STORAGE_KEY)
      .then((val) => {
        if (val === 'true') {
          setAuthScreen((prev) => (prev === 'splash' ? 'login' : prev));
        }
      })
      .catch(() => {});
  }, []);

  // Sync auth transitions:
  // - On logout: go directly to Login page (DriverAuthScreen), clear pushed screens, reset tab to 'home'
  // - On login: always land on the home page (DriverDashboardScreen)
  useEffect(() => {
    if (isAuthenticated) {
      wasAuthenticatedRef.current = true;
      AsyncStorage.setItem(DRIVER_ONBOARDING_STORAGE_KEY, 'true').catch(() => {});
      setActiveTab('home');
      setPushedScreen(null);
    } else if (wasAuthenticatedRef.current) {
      // User just logged out:
      // 1. Immediately go to the login screen
      setAuthScreen('login');
      // 2. Reset tab to home and clear pushed screens
      setActiveTab('home');
      setPushedScreen(null);
      // 3. Reset any active ride/shift states
      setRideState('idle');
      setIncomingBooking(null);
      setActiveBooking(null);
      wasAuthenticatedRef.current = false;
    }
  }, [isAuthenticated, setRideState, setIncomingBooking, setActiveBooking]);

  // The native splash (app.json) is the ONLY splash — no second in-app brand screen. While a
  // previous session is still being restored, hold a blank frame in the splash's own background
  // colour so the handoff is seamless and a returning, already-logged-in driver never flashes
  // through onboarding on the way back in.
  // Opening a notification (phone tray or the in-app list) goes to the screen it is about. An
  // active ride/dispatch screen still takes precedence on screen (see renderCurrentScreen), and a
  // ride request needs nothing extra: the pending-requests poll shows it if it is still offered.
  useEffect(() => {
    if (!pendingTarget || !isAuthenticated) return;
    const { event, recordType, recordId } = pendingTarget;
    clearPendingTarget();
    setPushedScreen(null);

    if (recordType === 'violation') {
      setActiveTab('violations');
      setFocusViolationId(recordId != null ? Number(recordId) : null);
    } else if (recordType === 'booking' && (event === 'booking_completed' || event === 'booking_cancelled')) {
      setActiveTab('trips');
    } else if (recordType === 'fare_configuration') {
      setActiveTab('home');
      openCenter();
    } else {
      setActiveTab('home');
    }
  }, [pendingTarget, isAuthenticated]);

  // A new app update is put to use as soon as it is downloaded, not only on a later launch, but
  // never in the middle of a ride, a ride request or a walk-in session.
  const [updateReady, setUpdateReady] = useState(false);
  useEffect(() => {
    if (__DEV__ || !Updates.isEnabled) return;
    Updates.checkForUpdateAsync()
      .then((check) => (check.isAvailable ? Updates.fetchUpdateAsync() : null))
      .then((fetched) => {
        if (fetched?.isNew) setUpdateReady(true);
      })
      .catch(() => {});
  }, []);
  const isBusyForUpdate = rideState !== 'idle' || hasRideRequest || hasQrSession || isManualRideVisible;
  useEffect(() => {
    if (updateReady && !isBusyForUpdate) Updates.reloadAsync().catch(() => {});
  }, [updateReady, isBusyForUpdate]);

  if (isRestoring) {
    return (
      <View style={[styles.container, { backgroundColor: '#FFFFFF' }]}>
        <StatusBar style="dark" />
      </View>
    );
  }

  const isRideFlowActive = rideState !== 'idle' || hasRideRequest;
  const isSelectingTricycle = isAuthenticated && needsTricycleSelection && !isRideFlowActive;
  // Only the map-driven ride states render full-bleed (they manage their own insets via
  // ScreenHeader's overlay variant); fare_collect is a plain content screen and keeps the
  // normal padded safe area.
  const isMapRideState =
    rideState === 'dispatch' ||
    (hasRideRequest && rideState === 'idle') ||
    rideState === 'accepted' ||
    rideState === 'arrived' ||
    rideState === 'in_transit';

  const goToTab = (tab: PrimaryTab) => {
    setPushedScreen(null);
    setActiveTab(tab);
  };

  const renderCurrentScreen = () => {
    // Held while a previous session is still being restored (app relaunch, reloaded web tab) so
    // a returning, already-logged-in driver never flashes through onboarding/login on the way
    // back in — DriverShiftContext resumes any in-progress ride on its own once `driver` lands.
    if (isRestoring) {
      return (
        <View style={styles.restoringContainer}>
          <ActivityIndicator size="large" color={COLORS.primary} />
        </View>
      );
    }

    if (!isAuthenticated) {
      switch (authScreen) {
        case 'login':
          return (
            <DriverAuthScreen
              onBack={() => setAuthScreen('splash')}
              onGoToRegister={() => setAuthScreen('verify')}
              onForgotPassword={() => setAuthScreen('forgot_password')}
            />
          );
        case 'forgot_password':
          return <DriverForgotPasswordScreen onBack={() => setAuthScreen('login')} />;
        case 'verify':
          return (
            <DriverFranchiseVerificationScreen
              onBack={() => setAuthScreen('login')}
              onVerified={() => setAuthScreen('register')}
            />
          );
        case 'register':
          return (
            <DriverRegistrationScreen
              onBack={() => setAuthScreen('verify')}
              onNext={(info) => {
                setPendingAccountInfo(info);
                setAuthScreen('set_password');
              }}
              onSignIn={() => setAuthScreen('login')}
              initialValues={pendingAccountInfo}
            />
          );
        case 'set_password':
          // Guards against reaching this screen with nothing collected yet (e.g. a stale
          // deep-link/reload) by sending the driver back to re-enter their account info.
          if (!pendingAccountInfo) {
            return (
              <DriverRegistrationScreen
                onBack={() => setAuthScreen('verify')}
                onNext={(info) => {
                  setPendingAccountInfo(info);
                  setAuthScreen('set_password');
                }}
                onSignIn={() => setAuthScreen('login')}
                initialValues={pendingAccountInfo}
              />
            );
          }
          return (
            <DriverSetPasswordScreen
              onBack={() => setAuthScreen('register')}
              accountInfo={pendingAccountInfo}
            />
          );
        default:
          return (
            <DriverOnboardingScreen
              onLogin={() => {
                AsyncStorage.setItem(DRIVER_ONBOARDING_STORAGE_KEY, 'true').catch(() => {});
                setAuthScreen('login');
              }}
              onRegister={() => setAuthScreen('verify')}
            />
          );
      }
    }

    // Login → Select tricycle → Home, for an account with 2+ tricycles (skipped if a ride resumed).
    if (isSelectingTricycle) {
      return <DriverSelectTricycleScreen onDone={finishTricycleSelection} />;
    }

    if (isRideFlowActive) {
      if (rideState === 'dispatch' || (hasRideRequest && rideState === 'idle')) {
        return <DriverDispatchScreen />;
      }
      if (rideState === 'accepted' || rideState === 'arrived') {
        return <DriverEnRoutePickupScreen />;
      }
      if (rideState === 'in_transit') {
        return <DriverInTransitScreen />;
      }
      if (rideState === 'fare_collect') {
        return <DriverFareCollectScreen />;
      }
    }

    if (isManualRideVisible) {
      return <DriverManualRideScreen />;
    }

    if (isQrSessionVisible) {
      return <DriverQrSessionScreen onBack={() => setIsQrSessionOpen(false)} />;
    }

    if (pushedScreen === 'tracking_settings') {
      return <TelematicsSettingsScreen onBack={() => setPushedScreen(null)} />;
    }

    if (pushedScreen === 'qr_code') {
      return <DriverQrCodeScreen onBack={() => setPushedScreen(null)} />;
    }

    if (pushedScreen === 'gcash_settings') {
      return <DriverGcashQrScreen onBack={() => setPushedScreen(null)} />;
    }

    if (pushedScreen === 'select_tricycle') {
      return (
        <DriverSelectTricycleScreen onBack={() => setPushedScreen(null)} onDone={() => setPushedScreen(null)} />
      );
    }

    if (activeTab === 'trips') {
      return <RideHistoryScreen />;
    }

    if (activeTab === 'violations') {
      return (
        <ViolationsHistoryScreen
          focusViolationId={focusViolationId}
          onFocusHandled={() => setFocusViolationId(null)}
        />
      );
    }

    if (activeTab === 'earnings') {
      return <DriverEarningsScreen />;
    }

    if (activeTab === 'profile') {
      return (
        <DriverProfileScreen
          onOpenTrackingSettings={() => setPushedScreen('tracking_settings')}
          onOpenQrCode={() => setPushedScreen('qr_code')}
          onOpenGcashSettings={() => setPushedScreen('gcash_settings')}
        />
      );
    }

    return (
      <DriverDashboardScreen
        onOpenProfile={() => goToTab('profile')}
        onOpenTrips={() => goToTab('trips')}
        onOpenEarnings={() => goToTab('earnings')}
        onOpenViolations={() => goToTab('violations')}
        onOpenQrSession={() => setIsQrSessionOpen(true)}
        onChangeTricycle={() => setPushedScreen('select_tricycle')}
      />
    );
  };

  // The map-driven ride screens (Dispatch, En Route, In Transit) manage their own full-bleed
  // map + floating header + insets, so they render outside the padded SafeAreaView below.
  const isFullBleedScreen = isAuthenticated && isMapRideState;
  const isTabBarVisible = isAuthenticated && !isRideFlowActive && !isSelectingTricycle && pushedScreen === null && !isQrSessionVisible && !isManualRideVisible;
  // Manual Ride in progress (a full-bleed map) and every primary tab (whose navy header runs up
  // under the status bar, same as the Passenger app) pad the status bar themselves — padding it
  // here too would double the gap above the header.
  // The Ride Session screen pads it too, so its full-screen "View route" map can run under the
  // status bar, and Collect Payment pads it inside its own page like the Passenger app's
  // end-of-ride screens.
  const ownsTopInset =
    isAuthenticated &&
    (isRideFlowActive
      ? rideState === 'fare_collect'
      : (isManualRideVisible && !!manualRide) || (!isManualRideVisible && isQrSessionVisible) || isTabBarVisible);

  if (isFullBleedScreen) {
    return (
      <View style={styles.container}>
        <StatusBar style="light" translucent backgroundColor="transparent" />
        <OfflineBanner />
        {renderCurrentScreen()}
        <NotificationsModal visible={isAuthenticated && isCenterOpen} onClose={closeCenter} />
      </View>
    );
  }

  return (
    <SafeAreaView style={styles.safeArea} edges={ownsTopInset ? [] : ['top']}>
      {/* No backgroundColor: with edge-to-edge the status bar is always transparent over the page,
          and passing a colour (unsupported there) left a black band above plain pages such as
          Collect Payment. */}
      <StatusBar style="dark" />
      <OfflineBanner />
      <View style={styles.container}>
        <View style={styles.screenViewport}>{renderCurrentScreen()}</View>

        {/* Same bottom-spacing rule as the Passenger app: respect the device's real safe-area
            inset where there is one, but never let the bar sit flush against the edge on
            devices without one (most Android phones have insets.bottom === 0). */}
        {isTabBarVisible && (
          <CurvedTabBar
            tabs={PRIMARY_TABS}
            activeKey={activeTab}
            onSelect={goToTab}
            bottomInset={Math.max(insets.bottom, Platform.OS === 'ios' ? 22 : 12)}
          />
        )}
      </View>
      <NotificationsModal visible={isAuthenticated && isCenterOpen} onClose={closeCenter} />
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <View style={{ flex: 1 }}>
        <SafeAreaProvider>
          <NetworkProvider>
            <ToastProvider>
              <DriverAuthProvider>
                <DriverNotificationsProvider>
                  <DriverShiftProvider>
                    <QrSessionProvider>
                      <ManualRideProvider>
                        <DriverAppNavigator />
                      </ManualRideProvider>
                    </QrSessionProvider>
                  </DriverShiftProvider>
                </DriverNotificationsProvider>
              </DriverAuthProvider>
            </ToastProvider>
          </NetworkProvider>
        </SafeAreaProvider>
      </View>
    </ErrorBoundary>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  container: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  restoringContainer: {
    flex: 1,
    backgroundColor: COLORS.background,
    alignItems: 'center',
    justifyContent: 'center',
  },
  screenViewport: {
    flex: 1,
  },
});
