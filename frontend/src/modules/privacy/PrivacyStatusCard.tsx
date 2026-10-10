import { useCallback, useEffect, useState } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { ShieldCheck, Eye } from 'lucide-react-native';
import { colors } from '../../theme/tokens';
import { Card } from '../../components/ds/Card';
import { AppButton } from '../../components/ds/AppButton';
import { privacyApi, type PrivacyStatus } from './privacyApi';
import { getCaptureState, stopSafetyPhotoCapture } from './safetyPhotoCapture';

export function formatClock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function PrivacyStatusCard() {
  const [status, setStatus] = useState<PrivacyStatus | null>(null);
  const [error, setError] = useState(false);
  const [revoking, setRevoking] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await privacyApi.status());
      setError(false);
    } catch {
      setError(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const revoke = async (incidentId: string) => {
    setRevoking(true);
    if (getCaptureState().incidentId === incidentId) stopSafetyPhotoCapture('revoked');
    try {
      await privacyApi.revoke(incidentId);
      await load();
    } catch {
      setError(true);
    } finally {
      setRevoking(false);
    }
  };

  const grants = status?.admin_access ?? [];
  return (
    <Card style={styles.card}>
      {error && !status ? (
        <Text style={styles.muted}>Could not load your privacy status. Please try again later.</Text>
      ) : !status ? (
        <Text style={styles.muted}>Checking who can see your data...</Text>
      ) : grants.length > 0 ? (
        grants.map((g) => (
          <View key={g.incident_id} style={styles.banner}>
            <View style={styles.row}>
              <Eye size={18} color={colors.warning} />
              <Text style={styles.bannerText}>Safety team can view your photos until {formatClock(g.expires_at)}</Text>
            </View>
            <AppButton variant="destructive" size="md" loading={revoking} onPress={() => void revoke(g.incident_id)}>
              Revoke
            </AppButton>
          </View>
        ))
      ) : (
        <View style={styles.row}>
          <ShieldCheck size={18} color={colors.success} />
          <Text style={styles.title}>Safety team has no access to your data</Text>
        </View>
      )}
      {status?.promises.map((p) => (
        <Text key={p} style={styles.promise}>
          {'•'} {p}
        </Text>
      ))}
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { padding: 16, gap: 10, marginBottom: 16 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  banner: { gap: 10, padding: 12, borderRadius: 14, backgroundColor: `${colors.warning}1a` },
  bannerText: { flex: 1, fontSize: 14, fontWeight: '600', color: colors.foreground },
  title: { flex: 1, fontSize: 14, fontWeight: '600', color: colors.foreground },
  muted: { fontSize: 13, color: colors.mutedForeground },
  promise: { fontSize: 13, lineHeight: 18, color: colors.mutedForeground },
});
