import { useCallback, useEffect, useMemo, useState } from 'react';
import { View, Text, ScrollView, Pressable, StyleSheet, ActivityIndicator } from 'react-native';
import { colors } from '../../theme/tokens';
import { NavBar } from '../../components/ds/NavBar';
import { Chip } from '../../components/ds/Chip';
import { EmptyState } from '../../components/ds/EmptyState';
import { AppButton } from '../../components/ds/AppButton';
import { riskApi, type RiskCell, type RiskZones } from './riskApi';
import { RiskBadge, RISK_COLORS, RISK_LABELS } from './RiskBadge';
import { RiskHeatMap } from './RiskHeatMap';

type When = 'now' | 'plus3' | 'tonight';
const WHEN_LABEL: Record<When, string> = { now: 'Now', plus3: '+3 hours', tonight: 'Tonight' };

export function whenToDate(when: When, now: Date = new Date()): Date {
  const d = new Date(now);
  if (when === 'plus3') d.setHours(d.getHours() + 3);
  if (when === 'tonight') {
    d.setHours(22, 0, 0, 0);
    if (d.getTime() < now.getTime()) return now; // already past 22:00: tonight is now
  }
  return d;
}

async function currentCoords(): Promise<{ lat: number; lng: number } | null> {
  const { locationService } = require('../location/services/locationService');
  const loc = await locationService.getCurrentLocation();
  return loc ? { lat: loc.coordinates.latitude, lng: loc.coordinates.longitude } : null;
}

export function RiskMapScreen({ onBack }: { onBack?: () => void }) {
  const [center, setCenter] = useState<{ lat: number; lng: number } | null>(null);
  const [when, setWhen] = useState<When>('now');
  const [data, setData] = useState<RiskZones | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<RiskCell | null>(null);

  const load = useCallback(async (c: { lat: number; lng: number }, w: When) => {
    setLoading(true);
    setError(null);
    setSelected(null);
    try {
      setData(await riskApi.zones(c.lat, c.lng, 3, whenToDate(w)));
    } catch {
      setError('Could not load risk information. Check your connection and try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  const start = useCallback(async () => {
    setLoading(true);
    setError(null);
    const c = await currentCoords();
    if (!c) {
      setLoading(false);
      setError('Location is needed to show nearby risk. Enable location permission and try again.');
      return;
    }
    setCenter(c);
    await load(c, when);
  }, [load, when]);

  useEffect(() => {
    start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pick = (w: When) => {
    setWhen(w);
    if (center) load(center, w);
  };

  const cells = useMemo(() => data?.cells ?? [], [data]);
  const empty = !loading && !error && data?.insufficient_data;

  return (
    <View style={styles.root}>
      <NavBar title="Risk zones" onBack={onBack} />
      <View style={styles.chips}>
        {(Object.keys(WHEN_LABEL) as When[]).map((w) => (
          <Chip key={w} active={when === w} onPress={() => pick(w)}>
            {WHEN_LABEL[w]}
          </Chip>
        ))}
      </View>

      <View style={styles.mapWrap}>
        {center ? (
          <RiskHeatMap center={center} cells={cells} onSelect={(id) => setSelected(cells.find((c) => c.id === id) ?? null)} />
        ) : null}
        {loading ? (
          <View style={styles.overlay} testID="risk-loading">
            <ActivityIndicator color={colors.primary} />
          </View>
        ) : null}
        {error ? (
          <View style={styles.overlay}>
            <EmptyState title="Risk map unavailable" body={error} action={<AppButton onPress={start}>Try again</AppButton>} />
          </View>
        ) : null}
        {empty ? (
          <View style={styles.overlayPassive} pointerEvents="none">
            <EmptyState title="Not enough community data in this area yet" body="Areas are only shown once enough different people have reported there. This is not a statement that the area is safe." />
          </View>
        ) : null}
      </View>

      <View style={styles.sheet} testID="risk-sheet">
        <View style={styles.grabber} />
        {selected ? (
          <ScrollView style={{ maxHeight: 220 }}>
            <View style={styles.row}>
              <Text style={styles.title}>Why this area</Text>
              <Pressable onPress={() => setSelected(null)} accessibilityLabel="Close details">
                <Text style={styles.link}>Close</Text>
              </Pressable>
            </View>
            <RiskBadge level={selected.level} />
            <Text style={styles.score}>Score {Math.round(selected.score)} / 100</Text>
            {selected.reasons.map((r) => (
              <Text key={r} style={styles.reason}>
                {'•'} {r}
              </Text>
            ))}
          </ScrollView>
        ) : (
          <>
            <Text style={styles.title}>Tap a coloured area to see why</Text>
            <View style={styles.legend} testID="risk-legend">
              {(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const).map((l) => (
                <View key={l} style={styles.legendItem}>
                  <View style={[styles.swatch, { backgroundColor: RISK_COLORS[l] }]} />
                  <Text style={styles.legendText}>{RISK_LABELS[l]}</Text>
                </View>
              ))}
            </View>
            <Text style={styles.note}>
              Based on community reports and emergencies from at least 3 different people per area, weighted towards recent events and the time you pick. A simple rule-based estimate, not a prediction. Lighting, weather and crowd density are not included.
            </Text>
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  chips: { flexDirection: 'row', gap: 8, paddingHorizontal: 16, paddingBottom: 8 },
  mapWrap: { flex: 1 },
  overlay: { ...(StyleSheet.absoluteFill as any), alignItems: 'center', justifyContent: 'center', backgroundColor: colors.background + 'cc' },
  overlayPassive: { position: 'absolute', left: 0, right: 0, top: 0, alignItems: 'center', backgroundColor: colors.background + 'e6' },
  sheet: { padding: 16, gap: 8, borderTopLeftRadius: 20, borderTopRightRadius: 20, backgroundColor: colors.background, borderTopWidth: 1, borderColor: colors.border },
  grabber: { alignSelf: 'center', width: 36, height: 4, borderRadius: 2, backgroundColor: colors.border },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  title: { fontSize: 16, fontWeight: '700', color: colors.foreground },
  link: { color: colors.primary, fontWeight: '600' },
  score: { fontSize: 13, color: colors.mutedForeground, marginTop: 6, fontWeight: '600' },
  reason: { fontSize: 14, color: colors.foreground, marginTop: 6, lineHeight: 20 },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  swatch: { width: 12, height: 12, borderRadius: 3 },
  legendText: { fontSize: 12, color: colors.mutedForeground },
  note: { fontSize: 12, color: colors.mutedForeground, lineHeight: 17 },
});
