import { View, Text, StyleSheet } from 'react-native';
import type { RiskLevel } from './riskApi';

export const RISK_COLORS: Record<RiskLevel, string> = {
  LOW: '#22c55e',
  MEDIUM: '#f59e0b',
  HIGH: '#f97316',
  CRITICAL: '#dc2626',
};

export const RISK_LABELS: Record<RiskLevel, string> = {
  LOW: 'Low risk',
  MEDIUM: 'Moderate risk',
  HIGH: 'High risk',
  CRITICAL: 'Very high risk',
};

export function RiskBadge({ level, insufficient }: { level: RiskLevel; insufficient?: boolean }) {
  const color = insufficient ? '#94a3b8' : RISK_COLORS[level];
  return (
    <View style={[styles.pill, { backgroundColor: color + '22', borderColor: color }]} testID="risk-badge">
      <View style={[styles.dot, { backgroundColor: color }]} />
      <Text style={[styles.text, { color }]}>{insufficient ? 'Not enough data' : RISK_LABELS[level]}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', borderWidth: 1, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4, gap: 6 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  text: { fontSize: 12, fontWeight: '700' },
});
