import { useCallback, useEffect, useMemo, useState } from 'react';
import { View, Text, ScrollView, RefreshControl, StyleSheet } from 'react-native';
import { colors } from '../../theme/tokens';
import { Card } from '../../components/ds/Card';
import { Chip } from '../../components/ds/Chip';
import { NavBar } from '../../components/ds/NavBar';
import { Badge } from '../../components/ds/Badge';
import { AppButton } from '../../components/ds/AppButton';
import { EmptyState } from '../../components/ds/EmptyState';
import { privacyApi, type ActivityRow } from './privacyApi';

const PAGE = 50;

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function dayLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Earlier';
  const today = new Date();
  const y = new Date();
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' });
}

function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const BY_LABEL: Record<ActivityRow['by'], string> = { you: 'You', system: 'Aegis', safety_team: 'Safety team' };

function groupByDay(rows: ActivityRow[]): Array<[string, ActivityRow[]]> {
  const out: Array<[string, ActivityRow[]]> = [];
  for (const r of rows) {
    const day = dayLabel(r.at);
    const last = out[out.length - 1];
    if (last && last[0] === day) last[1].push(r);
    else out.push([day, [r]]);
  }
  return out;
}

export function ActivityLogScreen({ onBack }: { onBack?: () => void }) {
  const [rows, setRows] = useState<ActivityRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [label, setLabel] = useState<string | null>(null);

  const load = useCallback(async (mode: 'initial' | 'refresh') => {
    if (mode === 'refresh') setRefreshing(true);
    try {
      const first = await privacyApi.activity({ limit: PAGE });
      setRows(first);
      setHasMore(first.length >= PAGE);
      setError(false);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load('initial');
  }, [load]);

  const loadMore = async () => {
    const last = rows[rows.length - 1];
    if (!last || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await privacyApi.activity({ limit: PAGE, before: last.at });
      setRows((cur) => [...cur, ...next]);
      setHasMore(next.length >= PAGE);
    } catch {
      setError(true);
    } finally {
      setLoadingMore(false);
    }
  };

  const labels = useMemo(() => Array.from(new Set(rows.map((r) => r.module_label))), [rows]);
  const shown = label ? rows.filter((r) => r.module_label === label) : rows;

  return (
    <View style={styles.screen}>
      <NavBar title="Activity log" onBack={onBack} />
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load('refresh')} />}
      >
        <Text style={styles.intro}>Everything that happened with your data, including anything the safety team did.</Text>

        {labels.length > 1 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
            <Chip active={label === null} onPress={() => setLabel(null)}>
              All
            </Chip>
            {labels.map((l) => (
              <Chip key={l} active={label === l} onPress={() => setLabel(l)}>
                {l}
              </Chip>
            ))}
          </ScrollView>
        ) : null}

        {loading ? (
          <Text style={styles.muted}>Loading your activity...</Text>
        ) : error && rows.length === 0 ? (
          <EmptyState
            title="Could not load activity"
            body="Check your connection and try again."
            action={
              <AppButton size="sm" onPress={() => void load('initial')}>
                Try again
              </AppButton>
            }
          />
        ) : shown.length === 0 ? (
          <EmptyState title="No activity yet" body="When something happens with your data, it will show up here." />
        ) : (
          groupByDay(shown).map(([day, list]) => (
            <View key={day} style={styles.group}>
              <Text style={styles.dayHeader}>{day}</Text>
              <Card style={styles.listCard}>
                {list.map((r, i) => (
                  <View
                    key={r.id ?? `${r.at}-${i}`}
                    style={[styles.row, i > 0 && styles.divider, r.by === 'safety_team' && styles.team]}
                  >
                    <View style={styles.rowText}>
                      <Text style={styles.title}>{r.title}</Text>
                      <Text style={styles.muted}>
                        {clock(r.at)} {'\u00B7'} {r.module_label}
                      </Text>
                    </View>
                    {r.by === 'safety_team' ? (
                      <Badge tone="warning">Safety team</Badge>
                    ) : (
                      <Text style={[styles.by, r.level === 'ERROR' && styles.failed]}>{BY_LABEL[r.by]}</Text>
                    )}
                  </View>
                ))}
              </Card>
            </View>
          ))
        )}

        {hasMore && !loading ? (
          <AppButton variant="outline" size="md" loading={loadingMore} onPress={() => void loadMore()}>
            Load more
          </AppButton>
        ) : null}
        {!loading && !hasMore && shown.length > 0 ? <Text style={styles.end}>That is all in your activity</Text> : null}
        {error && rows.length > 0 ? <Text style={styles.err}>Could not load more. Please try again.</Text> : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  scroll: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 32, gap: 10 },
  intro: { fontSize: 14, color: colors.mutedForeground, lineHeight: 20 },
  chips: { gap: 8, paddingVertical: 4 },
  group: { gap: 6, marginTop: 6 },
  dayHeader: { fontSize: 13, fontWeight: '700', color: colors.mutedForeground },
  listCard: { padding: 0, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 12 },
  rowText: { flex: 1, gap: 2 },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  team: { backgroundColor: `${colors.warning}14` },
  failed: { color: colors.destructive },
  end: { textAlign: 'center', fontSize: 12, color: colors.mutedForeground, marginTop: 8 },
  title: { fontSize: 15, fontWeight: '600', color: colors.foreground },
  by: { fontSize: 12, color: colors.mutedForeground },
  muted: { fontSize: 12, color: colors.mutedForeground },
  err: { fontSize: 13, color: colors.destructive },
});
