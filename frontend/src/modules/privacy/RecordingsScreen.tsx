import { useCallback, useEffect, useState } from 'react';
import { View, Text, ScrollView, Image, Pressable, Alert, RefreshControl, StyleSheet, Linking } from 'react-native';
import { Image as ImageIcon, Video, Mic, Trash2, Play, Square, UserX, Clock } from 'lucide-react-native';
import { colors } from '../../theme/tokens';
import { Card } from '../../components/ds/Card';
import { NavBar } from '../../components/ds/NavBar';
import { Dialog } from '../../components/ds/Dialog';
import { AppButton } from '../../components/ds/AppButton';
import { EmptyState } from '../../components/ds/EmptyState';
import { PrivacyStatusCard } from './PrivacyStatusCard';
import { privacyApi, type MyEvidence } from './privacyApi';

const KIND_LABEL = { photo: 'Photo', video: 'Video', audio: 'Audio', intruder_face: 'Unknown face' } as const;
const DEFAULT_URL_TTL_SEC = 3 * 60 * 60;

/** Locally-known evidence that has not reached the server yet (upload queue). */
type PendingItem = { jobId: string; incident_id: string; kind: MyEvidence['kind']; size_bytes: number; created_at: string };

function sizeLabel(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function durationLabel(sec?: number | null): string {
  if (!sec || sec <= 0) return '';
  const m = Math.floor(sec / 60);
  return `${m}:${String(Math.round(sec % 60)).padStart(2, '0')}`;
}

/** Loads jobs still waiting to upload. Lazy + defensive: the list must work without the queue. */
async function loadPending(): Promise<PendingItem[]> {
  try {
    const { getUploadQueue } = require('../../services/evidenceUploadService');
    const queue = await getUploadQueue();
    return (queue as any[])
      .filter((j) => j.status !== 'done')
      .map((j) => ({
        jobId: j.jobId,
        incident_id: j.incidentId,
        kind: j.kind,
        size_bytes: j.sizeBytes,
        created_at: new Date(j.createdAt).toISOString(),
      }));
  } catch {
    return [];
  }
}

let activePlayer: { id: string; player: any } | null = null;
function stopPlayback() {
  try {
    activePlayer?.player?.pause?.();
    activePlayer?.player?.remove?.();
  } catch {
    /* ignore */
  }
  activePlayer = null;
}

function when(iso?: string | null): string {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime())
    ? d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '';
}

/**
 * `onVerifyThen(action)` must run face verification and call `action` only if it succeeds.
 * Nothing is deleted unless that happens.
 */
export function RecordingsScreen({
  onBack,
  onVerifyThen,
}: {
  onBack?: () => void;
  onVerifyThen: (action: () => Promise<void>) => void;
}) {
  const [items, setItems] = useState<MyEvidence[]>([]);
  const [pending, setPending] = useState<PendingItem[]>([]);
  const [fetchedAt, setFetchedAt] = useState(0);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; items: MyEvidence[]; incidentId?: string } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const load = useCallback(async (refresh = false) => {
    if (refresh) setRefreshing(true);
    try {
      const list = await privacyApi.myEvidence({ limit: 100 });
      setItems(list);
      setFetchedAt(Date.now());
      setPending(await loadPending());
      setError(null);
      return list;
    } catch {
      setError('Could not load your recordings.');
      return null;
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => stopPlayback();
  }, [load]);

  /** Presigned urls last 3 h: refetch when expired so playback never hits a dead link. */
  const freshUrl = async (item: MyEvidence): Promise<string | null> => {
    const ttl = (item.expires_in ?? DEFAULT_URL_TTL_SEC) * 1000;
    const url = item.url ?? item.download_url ?? null;
    if (url && Date.now() < fetchedAt + ttl - 60_000) return url;
    const list = await load(true);
    const again = list?.find((i) => i.id === item.id);
    return again?.url ?? again?.download_url ?? null;
  };

  const play = async (item: MyEvidence) => {
    if (playingId === item.id) {
      stopPlayback();
      setPlayingId(null);
      return;
    }
    stopPlayback();
    setPlayingId(null);
    try {
      const url = await freshUrl(item);
      if (!url) throw new Error('no url');
      if (item.kind === 'audio') {
        const { createAudioPlayer } = require('expo-audio');
        const player = createAudioPlayer({ uri: url });
        activePlayer = { id: item.id, player };
        player.play();
        setPlayingId(item.id);
      } else {
        // Video: hand the presigned url to the system player (no in-app video library installed).
        await Linking.openURL(url);
      }
    } catch {
      Alert.alert('Could not play', 'Please try again in a moment.');
    }
  };

  const describe = (list: MyEvidence[]) => {
    const n = (k: MyEvidence['kind']) => list.filter((i) => i.kind === k).length;
    const parts = [
      [n('photo') + n('intruder_face'), 'photo'],
      [n('video'), 'video'],
      [n('audio'), 'audio recording'],
    ]
      .filter(([c]) => (c as number) > 0)
      .map(([c, w]) => `${c} ${w}${(c as number) === 1 ? '' : 's'}`);
    return parts.join(' and ') || 'recordings';
  };

  const flash = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  };

  const ask = (items: MyEvidence[], incidentId?: string) =>
    setConfirm({ title: `Delete ${describe(items)}${incidentId ? ' from this emergency' : ''}?`, items, incidentId });

  // Delete leads to face verification first; nothing is deleted unless it succeeds.
  const confirmDelete = () => {
    const c = confirm;
    setConfirm(null);
    if (!c) return;
    onVerifyThen(async () => {
      try {
        if (c.incidentId) await privacyApi.deleteIncidentEvidence(c.incidentId);
        else await Promise.all(c.items.map((i) => privacyApi.deleteEvidence(i.id)));
        const gone = new Set(c.items.map((i) => i.id));
        setItems((cur) => cur.filter((x) => !gone.has(x.id)));
        flash(`${c.items.length} recording${c.items.length === 1 ? '' : 's'} deleted`);
      } catch {
        Alert.alert('Could not delete', 'Please try again.');
      }
    });
  };

  const deleteOne = (item: MyEvidence) => ask([item]);
  const deleteIncident = (incidentId: string) => ask(items.filter((i) => i.incident_id === incidentId), incidentId);

  const incidents = Array.from(new Set([...items.map((i) => i.incident_id), ...pending.map((p) => p.incident_id)]));

  return (
    <View style={styles.screen}>
      <NavBar title="My recordings" onBack={onBack} />
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} />}
      >
        <PrivacyStatusCard />
        <Text style={styles.intro}>Deleting a recording needs a quick face check, and cannot be undone.</Text>

        {loading ? (
          <Text style={styles.muted}>Loading your recordings...</Text>
        ) : error ? (
          <EmptyState
            title="Something went wrong"
            body={error}
            action={
              <AppButton size="sm" onPress={() => void load()}>
                Try again
              </AppButton>
            }
          />
        ) : items.length === 0 && pending.length === 0 ? (
          <EmptyState title="No recordings" body="Photos, video and audio captured during an emergency are saved on your phone and uploaded securely when you are online." />
        ) : (
          <>
            <AppButton variant="outline" size="sm" onPress={() => ask(items)}>
              Delete all recordings
            </AppButton>
            {incidents.map((incidentId, idx) => (
            <View key={incidentId} style={styles.group}>
              <View style={styles.groupHead}>
                <Text style={styles.groupTitle}>Emergency {idx + 1}</Text>
                <AppButton variant="destructive" size="sm" onPress={() => deleteIncident(incidentId)}>
                  Delete all
                </AppButton>
              </View>
              {pending
                .filter((p) => p.incident_id === incidentId)
                .map((p) => (
                  <Card key={p.jobId} style={styles.item}>
                    <View style={[styles.thumb, styles.thumbIcon]}>
                      <Clock size={22} color={colors.mutedForeground} />
                    </View>
                    <View style={styles.itemText}>
                      <Text style={styles.itemTitle}>{KIND_LABEL[p.kind] ?? p.kind}</Text>
                      <Text style={styles.muted}>
                        {[when(p.created_at), sizeLabel(p.size_bytes)].filter(Boolean).join(' · ')}
                      </Text>
                      <Text style={styles.badgeWait}>Waiting for internet</Text>
                    </View>
                  </Card>
                ))}
              {items
                .filter((i) => i.incident_id === incidentId)
                .map((item) => {
                  const isPhoto = item.kind === 'photo' || item.kind === 'intruder_face';
                  const Icon = isPhoto ? ImageIcon : item.kind === 'video' ? Video : Mic;
                  const url = item.url ?? item.download_url ?? null;
                  const meta = [when(item.created_at), sizeLabel(item.size_bytes), durationLabel(item.duration_sec)]
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    <Card key={item.id} style={styles.item}>
                      {isPhoto && url ? (
                        <Image source={{ uri: url }} style={styles.thumb} accessibilityLabel="Photo thumbnail" />
                      ) : (
                        <View style={[styles.thumb, styles.thumbIcon]}>
                          <Icon size={22} color={colors.mutedForeground} />
                        </View>
                      )}
                      <View style={styles.itemText}>
                        <View style={styles.titleRow}>
                          <Text style={styles.itemTitle}>{KIND_LABEL[item.kind] ?? item.kind}</Text>
                          {item.kind === 'intruder_face' ? <UserX size={14} color={colors.destructive} /> : null}
                        </View>
                        <Text style={styles.muted}>{meta}</Text>
                        {typeof item.faces_detected === 'number' && item.faces_detected > 0 ? (
                          <Text style={styles.badgeFace}>
                            {item.faces_detected} face{item.faces_detected === 1 ? '' : 's'} detected
                          </Text>
                        ) : null}
                      </View>
                      {item.kind === 'audio' || item.kind === 'video' ? (
                        <Pressable
                          onPress={() => void play(item)}
                          accessibilityRole="button"
                          accessibilityLabel={playingId === item.id ? `Stop ${item.kind}` : `Play ${item.kind}`}
                          style={styles.trash}
                        >
                          {playingId === item.id ? (
                            <Square size={20} color={colors.foreground} />
                          ) : (
                            <Play size={20} color={colors.foreground} />
                          )}
                        </Pressable>
                      ) : null}
                      <Pressable
                        onPress={() => deleteOne(item)}
                        accessibilityRole="button"
                        accessibilityLabel={`Delete ${item.kind}`}
                        style={styles.trash}
                      >
                        <Trash2 size={20} color={colors.destructive} />
                      </Pressable>
                    </Card>
                  );
                })}
            </View>
          ))}
          </>
        )}
      </ScrollView>
      {toast ? (
        <View style={styles.toast}>
          <Text style={styles.toastText}>{toast}</Text>
        </View>
      ) : null}
      <Dialog
        open={!!confirm}
        onClose={() => setConfirm(null)}
        title={confirm?.title ?? ''}
        body="This can not be undone. You will be asked to verify your face first."
        actions={
          <>
            <AppButton variant="outline" size="md" onPress={() => setConfirm(null)}>
              Cancel
            </AppButton>
            <AppButton variant="destructive" size="md" onPress={confirmDelete}>
              Delete
            </AppButton>
          </>
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  scroll: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 32, gap: 10 },
  intro: { fontSize: 13, color: colors.mutedForeground },
  group: { gap: 8, marginTop: 8 },
  groupHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  groupTitle: { fontSize: 16, fontWeight: '700', color: colors.foreground },
  item: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 10 },
  thumb: { width: 56, height: 56, borderRadius: 12, backgroundColor: colors.secondary },
  thumbIcon: { alignItems: 'center', justifyContent: 'center' },
  itemText: { flex: 1 },
  itemTitle: { fontSize: 15, fontWeight: '600', color: colors.foreground },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  badgeWait: { fontSize: 12, fontWeight: '600', color: colors.warning },
  badgeFace: { fontSize: 12, fontWeight: '600', color: colors.primary },
  trash: { padding: 10 },
  muted: { fontSize: 12, color: colors.mutedForeground },
  toast: { position: 'absolute', bottom: 28, left: 20, right: 20, padding: 14, borderRadius: 14, backgroundColor: colors.foreground },
  toastText: { color: colors.background, textAlign: 'center', fontWeight: '600' },
});
