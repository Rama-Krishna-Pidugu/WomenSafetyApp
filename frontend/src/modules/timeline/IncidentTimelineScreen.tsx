import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { View, Text, ScrollView, RefreshControl, StyleSheet } from 'react-native';
import { colors } from '../../theme/tokens';
import { Screen } from '../../components/ds/Screen';
import { NavBar } from '../../components/ds/NavBar';
import { Card } from '../../components/ds/Card';
import { Chip } from '../../components/ds/Chip';
import { AppButton } from '../../components/ds/AppButton';
import { EmptyState } from '../../components/ds/EmptyState';
import { TimelineItem } from '../../components/ds/TimelineItem';
import { LiveTrackingMapView } from '../../components/app/LiveTrackingMapView';
import { timelineApi, type GpsPoint, type TimelineEvent, type TimelineSummary } from './timelineApi';
import {
  FILTERS,
  RESPONSE_LABEL,
  buildRows,
  dayLabel,
  distanceMeters,
  formatDistance,
  formatDuration,
  recordingsText,
  timeLabel,
  type FilterKey,
} from './timelineModel';

export type IncidentTimelineParams = { incidentId: string };

interface Props {
  incidentId: string;
  onBack?: () => void;
  /** Open the My Recordings screen. Omit when that route is not available. */
  onOpenRecordings?: () => void;
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.fact}>
      <Text style={styles.factValue}>{value}</Text>
      <Text style={styles.factLabel}>{label}</Text>
    </View>
  );
}

function GpsTrail({ points }: { points: GpsPoint[] }) {
  if (points.length === 0) {
    return <Text style={styles.muted}>No location points were recorded for this incident.</Text>;
  }
  const first = points[0];
  const last = points[points.length - 1];
  const dist = formatDistance(distanceMeters(points));
  return (
    <View>
      {points.length >= 2 ? (
        <View style={styles.map}>
          <LiveTrackingMapView
            userLocation={{ lat: last.latitude, lng: last.longitude }}
            origin={{ lat: first.latitude, lng: first.longitude }}
            routes={[{ id: 'trail', points: points.map((p) => [p.latitude, p.longitude] as [number, number]), isPrimary: true }]}
            height={200}
          />
        </View>
      ) : null}
      <Text style={styles.muted}>
        {points.length} location point{points.length > 1 ? 's' : ''}
        {points.length > 1 ? ` · about ${dist} covered` : ''}
      </Text>
      <Text style={styles.muted}>
        First at {timeLabel(first.timestamp)} · last at {timeLabel(last.timestamp)}
      </Text>
    </View>
  );
}

export function IncidentTimelineScreen({ incidentId, onBack, onOpenRecordings }: Props) {
  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [summary, setSummary] = useState<TimelineSummary | null>(null);
  const [points, setPoints] = useState<GpsPoint[]>([]);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (refresh = false) => {
      if (refresh) setRefreshing(true);
      try {
        const [ev, sum, pts] = await Promise.all([
          timelineApi.events(incidentId),
          timelineApi.summary(incidentId),
          timelineApi.locations(incidentId).catch(() => [] as GpsPoint[]),
        ]);
        setEvents(ev);
        setSummary(sum);
        setPoints(pts);
        setError(null);
      } catch {
        setError('We could not load this timeline. Check your connection and try again.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [incidentId],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const rows = useMemo(() => buildRows(events, summary?.categories ?? {}, filter), [events, summary, filter]);
  const counts = summary?.counts.by_category;
  const rec = summary?.counts.recordings;
  const hasRecordings = !!rec && rec.audio + rec.video + rec.photo > 0;

  let body;
  if (loading) {
    body = <Text style={styles.centerText}>Loading the timeline...</Text>;
  } else if (error) {
    body = (
      <EmptyState
        title="Could not load timeline"
        body={error}
        action={<AppButton size="sm" onPress={() => void load()}>Try again</AppButton>}
      />
    );
  } else if (events.length === 0) {
    body = <EmptyState title="Nothing recorded yet" body="Events from this emergency will appear here as they happen." />;
  } else {
    body = (
      <>
        <Card style={styles.card}>
          <Text style={styles.cardTitle}>Summary</Text>
          <View style={styles.facts}>
            <Fact label="SOS started" value={summary?.sos_time ? `${dayLabel(summary.sos_time)}, ${timeLabel(summary.sos_time)}` : '—'} />
            <Fact label="Duration" value={formatDuration(summary?.duration_seconds ?? 0)} />
          </View>
          <View style={[styles.statusChip, summary?.response_status === 'resolved' && styles.statusOk]}>
            <Text style={styles.statusText}>{RESPONSE_LABEL[summary?.response_status ?? 'unknown'] ?? 'No response yet'}</Text>
          </View>
          <Text style={styles.muted}>
            {summary?.counts.calls ?? 0} call(s) · {summary?.counts.messages ?? 0} message(s) · {summary?.counts.gps_points ?? 0} location point(s)
          </Text>
        </Card>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
          {FILTERS.map((f) => (
            <Chip key={f.key} active={filter === f.key} onPress={() => setFilter(f.key)}>
              {f.key === 'all' ? f.label : `${f.label} ${counts?.[f.key] ?? 0}`}
            </Chip>
          ))}
        </ScrollView>

        {rows.length === 0 ? (
          <Text style={styles.centerText}>Nothing in this category.</Text>
        ) : (
          <View style={styles.timeline}>
            {rows.map((r, i) => {
              const showDay = i === 0 || dayLabel(rows[i - 1].at) !== dayLabel(r.at);
              return (
                <Fragment key={r.key}>
                  {showDay ? <Text style={styles.day}>{dayLabel(r.at)}</Text> : null}
                  <TimelineItem time={timeLabel(r.at)} title={r.title} tone={r.tone} last={i === rows.length - 1} />
                </Fragment>
              );
            })}
          </View>
        )}

        {filter === 'all' || filter === 'location' ? (
          <Card style={styles.card}>
            <Text style={styles.cardTitle}>Where you were</Text>
            <GpsTrail points={points} />
          </Card>
        ) : null}

        {(filter === 'all' || filter === 'recording') && hasRecordings ? (
          <Card style={styles.card}>
            <Text style={styles.cardTitle}>Recordings</Text>
            <Text style={styles.muted}>{recordingsText(rec!)}</Text>
            {onOpenRecordings ? (
              <AppButton size="sm" variant="outline" onPress={onOpenRecordings} style={styles.rowButton}>
                Open My Recordings
              </AppButton>
            ) : null}
          </Card>
        ) : null}
      </>
    );
  }

  return (
    <Screen>
      <NavBar title="Incident timeline" onBack={onBack} />
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} />}
      >
        {body}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, paddingBottom: 48, gap: 16 },
  card: { gap: 8 },
  cardTitle: { fontSize: 16, fontWeight: '700', color: colors.foreground },
  facts: { flexDirection: 'row', gap: 24 },
  fact: { flexShrink: 1 },
  factValue: { fontSize: 17, fontWeight: '700', color: colors.foreground },
  factLabel: { fontSize: 13, color: colors.mutedForeground },
  statusChip: { alignSelf: 'flex-start', borderRadius: 999, paddingHorizontal: 12, paddingVertical: 4, backgroundColor: colors.warning },
  statusOk: { backgroundColor: colors.success },
  statusText: { color: colors.warningForeground, fontWeight: '700', fontSize: 13 },
  chips: { gap: 8, paddingVertical: 2 },
  timeline: { gap: 0 },
  day: { fontSize: 13, fontWeight: '700', color: colors.mutedForeground, marginVertical: 10, textTransform: 'uppercase' },
  map: { height: 200, borderRadius: 12, overflow: 'hidden', marginBottom: 8 },
  muted: { fontSize: 14, color: colors.mutedForeground },
  centerText: { textAlign: 'center', color: colors.mutedForeground, paddingVertical: 32 },
  rowButton: { alignSelf: 'flex-start' },
});
