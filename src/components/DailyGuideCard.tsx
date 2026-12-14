import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { ShieldCheck, CalendarClock, X } from 'lucide-react-native';
import { COLORS, RADIUS, SPACING, TYPOGRAPHY } from '../constants/theme';
import { guideFor } from '../constants/driverGuides';
import { closeLoginGuide, readLoginGuide } from '../utils/loginGuide';
import type { CodingStatus } from '../types';

interface Props {
  codingStatus?: CodingStatus | null;
  compact?: boolean;
}

/**
 * This login's reminder: one road-safety or driving-rule reminder on the home panel, styled like the
 * panel's other banners (Franchise Suspended). On the unit's coding day and the day before, a
 * short coding notice is added at the bottom. The ✕ hides it until the next login,
 * which shows a new reminder.
 */
export default function DailyGuideCard({ codingStatus, compact = false }: Props) {
  // Null until storage is read (so a card already closed never flashes on open), and once closed.
  const [index, setIndex] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    readLoginGuide().then((g) => {
      if (active && !g.closed) setIndex(g.index);
    });
    return () => {
      active = false;
    };
  }, []);

  if (index === null) return null;

  const { tip, coding } = guideFor(index, codingStatus?.restricted_days, !!codingStatus?.is_restricted_today);

  const dismiss = () => {
    setIndex(null);
    closeLoginGuide();
  };

  const codingToday = coding?.kind === 'today';

  return (
    <View
      style={styles.card}
      accessibilityRole="summary"
      accessibilityLabel={`${tip.title}. ${tip.body}${coding ? ` ${coding.text}` : ''}`}
    >
      <View style={styles.icon}>
        <ShieldCheck size={16} color={COLORS.primary} />
      </View>
      <View style={styles.text}>
        <Text style={styles.title} numberOfLines={1}>{tip.title}</Text>
        <Text style={styles.body} numberOfLines={compact ? 2 : 3}>{tip.body}</Text>
        {coding && (
          <View style={[styles.coding, codingToday ? styles.codingToday : styles.codingTomorrow]}>
            <CalendarClock size={13} color={codingToday ? COLORS.amberDark : COLORS.primary} />
            <Text style={[styles.codingText, { color: codingToday ? COLORS.amberDark : COLORS.primary }]} numberOfLines={2}>
              {coding.text}
            </Text>
          </View>
        )}
      </View>
      <TouchableOpacity
        onPress={dismiss}
        hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
        accessibilityRole="button"
        accessibilityLabel="Hide this reminder"
        style={styles.close}
      >
        <X size={14} color={COLORS.textMuted} />
      </TouchableOpacity>
    </View>
  );
}

// Same shape and type as the home panel's statusBanner (DriverDashboardScreen), theme colors only.
const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    gap: 10,
    borderRadius: RADIUS.lg,
    padding: SPACING.sm + 2,
    borderWidth: 1,
    backgroundColor: COLORS.backgroundSubtle,
    borderColor: COLORS.border,
  },
  icon: { paddingTop: 1 },
  text: { flex: 1, gap: 2 },
  title: { ...TYPOGRAPHY.bodySmall, fontWeight: '700', color: COLORS.primary },
  body: { ...TYPOGRAPHY.caption, color: COLORS.textSecondary },
  coding: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 6,
    paddingVertical: 5,
    paddingHorizontal: 8,
    borderRadius: RADIUS.sm,
  },
  codingToday: { backgroundColor: COLORS.amberLight },
  codingTomorrow: { backgroundColor: COLORS.primaryTint },
  codingText: { ...TYPOGRAPHY.caption, fontWeight: '600', flex: 1 },
  close: { padding: 2 },
});
