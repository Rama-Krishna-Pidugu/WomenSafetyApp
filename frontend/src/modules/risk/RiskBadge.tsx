import { View, Text, StyleSheet } from 'react-native';
import type { RiskLevel, RiskCategory } from './riskApi';

export const RISK_COLORS: Record<RiskLevel, string> & Record<RiskCategory, string> = {
  LOW: '#22c55e',      // Safe Zone (Green)
  MEDIUM: '#f59e0b',   // Moderate Risk (Amber/Yellow)
  HIGH: '#f97316',     // High Risk (Orange)
  CRITICAL: '#dc2626', // Crime Hotspot (Red)
  'Safe Zone': '#22c55e',
  'Moderate Risk': '#f59e0b',
  'High Risk': '#f97316',
  'Crime Hotspot': '#dc2626',
};

export const RISK_LABELS: Record<RiskLevel, RiskCategory> = {
  LOW: 'Safe Zone',
  MEDIUM: 'Moderate Risk',
  HIGH: 'High Risk',
  CRITICAL: 'Crime Hotspot',
};

export const RISK_THRESHOLDS: {
  category: RiskCategory;
  level: RiskLevel;
  range: string;
  min: number;
  max: number;
  color: string;
  description: string;
}[] = [
  {
    category: 'Safe Zone',
    level: 'LOW',
    range: '0 – 24',
    min: 0,
    max: 24.9,
    color: '#22c55e',
    description: 'Minimal or no safety incidents reported by community members.',
  },
  {
    category: 'Moderate Risk',
    level: 'MEDIUM',
    range: '25 – 49',
    min: 25,
    max: 49.9,
    color: '#f59e0b',
    description: 'Occasional community reports or caution warranted during evening hours.',
  },
  {
    category: 'High Risk',
    level: 'HIGH',
    range: '50 – 74',
    min: 50,
    max: 74.9,
    color: '#f97316',
    description: 'Elevated incident history or safety alerts; avoid isolated routes.',
  },
  {
    category: 'Crime Hotspot',
    level: 'CRITICAL',
    range: '75 – 100',
    min: 75,
    max: 100,
    color: '#dc2626',
    description: 'Frequent verified incidents or active danger cluster reported.',
  },
];

export function scoreToCategory(score: number): RiskCategory {
  if (score < 25) return 'Safe Zone';
  if (score < 50) return 'Moderate Risk';
  if (score < 75) return 'High Risk';
  return 'Crime Hotspot';
}

export function scoreToLevel(score: number): RiskLevel {
  if (score < 25) return 'LOW';
  if (score < 50) return 'MEDIUM';
  if (score < 75) return 'HIGH';
  return 'CRITICAL';
}

export function scoreToColor(score: number): string {
  return RISK_COLORS[scoreToLevel(score)];
}

export function RiskBadge({
  level,
  category,
  insufficient,
}: {
  level?: RiskLevel;
  category?: RiskCategory;
  insufficient?: boolean;
}) {
  const resolvedLevel: RiskLevel = level || (category === 'Crime Hotspot' ? 'CRITICAL' : category === 'High Risk' ? 'HIGH' : category === 'Moderate Risk' ? 'MEDIUM' : 'LOW');
  const labelText = insufficient ? 'Not enough data' : (category || RISK_LABELS[resolvedLevel]);
  const color = insufficient ? '#94a3b8' : RISK_COLORS[resolvedLevel];

  return (
    <View style={[styles.pill, { backgroundColor: color + '22', borderColor: color }]} testID="risk-badge">
      <View style={[styles.dot, { backgroundColor: color }]} />
      <Text style={[styles.text, { color }]}>{labelText}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
    gap: 6,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  text: { fontSize: 12, fontWeight: '700' },
});
