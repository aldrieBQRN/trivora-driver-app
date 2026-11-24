import React, { useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, FlatList } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MapPin, Flag, Users, ChevronRight } from 'lucide-react-native';
import { COLORS, RADIUS, SPACING, TYPOGRAPHY, FONT_FAMILY } from '../constants/theme';
import type { IncomingBooking } from '../types';

type SortKey = 'nearest' | 'fare' | 'ending';

const SORTS: { key: SortKey; label: string }[] = [
  { key: 'nearest', label: 'Nearest' },
  { key: 'fare', label: 'Highest fare' },
  { key: 'ending', label: 'Ending soon' },
];

/** How long a request that just arrived keeps its "NEW" tag. */
const NEW_TAG_MS = 6000;

interface Props {
  requests: IncomingBooking[];
  onOpen: (request: IncomingBooking) => void;
  onDecline: (bookingId: number | string) => void;
  /** Called when one or more requests ran out of time, so they leave the queue (and, with none
   * left, the driver goes straight back to the home screen). */
  onExpire: () => void;
}

function secondsLeft(r: IncomingBooking, now: number): number | null {
  return r.offerExpiresAtMs != null ? Math.max(0, Math.ceil((r.offerExpiresAtMs - now) / 1000)) : null;
}

/**
 * Every ride request open to this driver at once, so they choose which to take instead of being
 * handed the first one. Compact rows (about six on screen, any number by scrolling), sortable,
 * each with its own countdown and Decline; tapping a row opens it with the map and Slide to
 * Accept. A request that just arrived is tagged NEW; one whose time ran out drops off.
 */
export default function RideRequestList({ requests, onOpen, onDecline, onExpire }: Props) {
  const insets = useSafeAreaInsets();
  const [sort, setSort] = useState<SortKey>('nearest');
  const [now, setNow] = useState(Date.now());
  const firstSeen = useRef<Record<string, number>>({});

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  requests.forEach((r) => {
    if (firstSeen.current[String(r.id)] == null) firstSeen.current[String(r.id)] = Date.now();
  });

  const visible = useMemo(() => {
    const open = requests.filter((r) => secondsLeft(r, now) !== 0);
    const dist = (r: IncomingBooking) => r.pickupDistanceKm ?? Number.MAX_VALUE;
    const left = (r: IncomingBooking) => secondsLeft(r, now) ?? Number.MAX_VALUE;
    return [...open].sort((a, b) =>
      sort === 'fare' ? b.fare - a.fare : sort === 'ending' ? left(a) - left(b) : dist(a) - dist(b)
    );
  }, [requests, sort, now]);

  // A request whose countdown reached 0 leaves the queue right away, instead of waiting for the
  // next server check.
  const expiredCount = requests.length - visible.length;
  useEffect(() => {
    if (expiredCount > 0) onExpire();
  }, [expiredCount]);

  return (
    <View style={[styles.container, { paddingTop: insets.top + SPACING.md }]}>
      <View style={styles.header}>
        <Text style={styles.eyebrow}>RIDE REQUESTS</Text>
        <Text style={styles.title}>
          {visible.length} {visible.length === 1 ? 'passenger is' : 'passengers are'} waiting
        </Text>
        <Text style={styles.subtitle}>Tap a request to see the route and accept it.</Text>
      </View>

      <View style={styles.chips}>
        {SORTS.map((s) => (
          <TouchableOpacity
            key={s.key}
            onPress={() => setSort(s.key)}
            style={[styles.chip, sort === s.key && styles.chipActive]}
            accessibilityRole="button"
            accessibilityState={{ selected: sort === s.key }}
          >
            <Text style={[styles.chipText, sort === s.key && styles.chipTextActive]}>{s.label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <FlatList
        data={visible}
        keyExtractor={(r) => String(r.id)}
        contentContainerStyle={{ paddingHorizontal: SPACING.md, paddingBottom: insets.bottom + SPACING.lg, gap: SPACING.sm }}
        ListEmptyComponent={<Text style={styles.empty}>Checking for ride requests…</Text>}
        renderItem={({ item }) => {
          const secs = secondsLeft(item, now);
          const urgent = secs != null && secs <= 6;
          const isNew = now - (firstSeen.current[String(item.id)] ?? 0) < NEW_TAG_MS;
          return (
            <TouchableOpacity
              style={styles.card}
              onPress={() => onOpen(item)}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel={`Ride request, ${item.pickupDistanceKm != null ? `${item.pickupDistanceKm} kilometers to pick-up, ` : ''}fare ${item.fare.toFixed(2)} pesos. Open`}
            >
              <View style={styles.cardTop}>
                {secs != null && (
                  <View style={[styles.ring, urgent && styles.ringUrgent]}>
                    <Text style={[styles.ringText, urgent && styles.ringTextUrgent]}>{secs}</Text>
                  </View>
                )}
                <View style={styles.flex}>
                  <View style={styles.distanceRow}>
                    <Text style={styles.distance} numberOfLines={1}>
                      {item.pickupDistanceKm != null ? `${item.pickupDistanceKm} km to pick-up` : 'Nearby pick-up'}
                    </Text>
                    {isNew && <Text style={styles.newTag}>NEW</Text>}
                  </View>
                  <Text style={styles.meta} numberOfLines={1}>
                    {item.passengerCount} passenger{item.passengerCount !== 1 ? 's' : ''} · {(item.paymentMethod || 'cash').toUpperCase()}
                  </Text>
                </View>
                <Text style={styles.fare}>₱{item.fare.toFixed(2)}</Text>
              </View>

              <View style={styles.route}>
                <View style={styles.routeRow}>
                  <MapPin size={13} color={COLORS.primary} />
                  <Text style={styles.routeText} numberOfLines={1}>{item.pickup}</Text>
                </View>
                <View style={styles.routeRow}>
                  <Flag size={13} color={COLORS.textSecondary} />
                  <Text style={styles.routeText} numberOfLines={1}>{item.dropoff}</Text>
                </View>
              </View>

              <View style={styles.cardBottom}>
                <TouchableOpacity
                  onPress={() => onDecline(item.id)}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  accessibilityRole="button"
                  accessibilityLabel="Decline this request"
                >
                  <Text style={styles.decline}>Decline</Text>
                </TouchableOpacity>
                <View style={styles.viewRow}>
                  <Users size={13} color={COLORS.primary} />
                  <Text style={styles.view}>View & accept</Text>
                  <ChevronRight size={14} color={COLORS.primary} />
                </View>
              </View>
            </TouchableOpacity>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.darkBackground },
  header: { paddingHorizontal: SPACING.lg, marginBottom: SPACING.md },
  eyebrow: { ...TYPOGRAPHY.label, color: 'rgba(255,255,255,0.7)', letterSpacing: 2 },
  title: { ...TYPOGRAPHY.h1, color: '#FFFFFF', marginTop: 4 },
  subtitle: { ...TYPOGRAPHY.bodySmall, color: 'rgba(255,255,255,0.7)', marginTop: 2 },
  chips: { flexDirection: 'row', gap: SPACING.sm, paddingHorizontal: SPACING.md, marginBottom: SPACING.md },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: RADIUS.full,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.3)',
  },
  chipActive: { backgroundColor: '#FFFFFF', borderColor: '#FFFFFF' },
  chipText: { ...TYPOGRAPHY.caption, color: '#FFFFFF' },
  chipTextActive: { color: COLORS.primary, fontWeight: '700' },
  empty: { ...TYPOGRAPHY.body, color: 'rgba(255,255,255,0.7)', textAlign: 'center', marginTop: SPACING.xl },
  card: { backgroundColor: COLORS.surface, borderRadius: RADIUS.lg, padding: SPACING.md, gap: SPACING.sm },
  cardTop: { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm },
  flex: { flex: 1 },
  ring: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 2,
    borderColor: COLORS.primaryLight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ringUrgent: { borderColor: COLORS.danger },
  ringText: { fontFamily: FONT_FAMILY, fontSize: 14, fontWeight: '800', color: COLORS.primary },
  ringTextUrgent: { color: COLORS.danger },
  distanceRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  distance: { ...TYPOGRAPHY.bodyLarge, color: COLORS.textPrimary, flexShrink: 1 },
  newTag: {
    ...TYPOGRAPHY.micro,
    color: COLORS.success,
    backgroundColor: COLORS.successLight,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: RADIUS.xs,
    overflow: 'hidden',
  },
  meta: { ...TYPOGRAPHY.caption, color: COLORS.textSecondary, marginTop: 1 },
  fare: { ...TYPOGRAPHY.h2, color: COLORS.primary },
  route: { gap: 4 },
  routeRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  routeText: { ...TYPOGRAPHY.bodySmall, color: COLORS.textPrimary, flex: 1 },
  cardBottom: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderTopWidth: 1,
    borderTopColor: COLORS.borderLight,
    paddingTop: SPACING.sm,
  },
  decline: { ...TYPOGRAPHY.bodySmall, color: COLORS.textSecondary },
  viewRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  view: { ...TYPOGRAPHY.bodySmall, fontWeight: '700', color: COLORS.primary },
});
