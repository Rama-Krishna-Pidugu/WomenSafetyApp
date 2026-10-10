import { useCallback, useEffect, useState } from 'react';
import { View, Text, ScrollView, Image, Pressable, Alert, RefreshControl, StyleSheet } from 'react-native';
import { Image as ImageIcon, Video, Mic, Trash2 } from 'lucide-react-native';
import { colors } from '../../theme/tokens';
import { Card } from '../../components/ds/Card';
import { NavBar } from '../../components/ds/NavBar';
import { Dialog } from '../../components/ds/Dialog';
import { AppButton } from '../../components/ds/AppButton';
import { EmptyState } from '../../components/ds/EmptyState';
import { PrivacyStatusCard } from './PrivacyStatusCard';
import { privacyApi, type MyEvidence } from './privacyApi';

const KIND_LABEL = { photo: 'Photo', video: 'Video', audio: 'Audio' } as const;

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
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; items: MyEvidence[]; incidentId?: string } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const load = useCallback(async (refresh = false) => {
    if (refresh) setRefreshing(true);
    try {
      setItems(await privacyApi.myEvidence({ limit: 100 }));
      setError(null);
    } catch {
      setError('Could not load your recordings.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const describe = (list: MyEvidence[]) => {
    const n = (k: MyEvidence['kind']) => list.filter((i) => i.kind === k).length;
    const parts = [
      [n('photo'), 'photo'],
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

  const incidents = Array.from(new Set(items.map((i) => i.incident_id)));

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
        ) : items.length === 0 ? (
          <EmptyState title="No recordings" body="Photos, video and audio captured during an emergency will appear here." />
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
              {items
                .filter((i) => i.incident_id === incidentId)
                .map((item) => {
                  const Icon = item.kind === 'photo' ? ImageIcon : item.kind === 'video' ? Video : Mic;
                  return (
                    <Card key={item.id} style={styles.item}>
                      {item.kind === 'photo' && item.download_url ? (
                        <Image source={{ uri: item.download_url }} style={styles.thumb} accessibilityLabel="Photo thumbnail" />
                      ) : (
                        <View style={[styles.thumb, styles.thumbIcon]}>
                          <Icon size={22} color={colors.mutedForeground} />
                        </View>
                      )}
                      <View style={styles.itemText}>
                        <Text style={styles.itemTitle}>{KIND_LABEL[item.kind] ?? item.kind}</Text>
                        <Text style={styles.muted}>{when(item.created_at)}</Text>
                      </View>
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
  trash: { padding: 10 },
  muted: { fontSize: 12, color: colors.mutedForeground },
  toast: { position: 'absolute', bottom: 28, left: 20, right: 20, padding: 14, borderRadius: 14, backgroundColor: colors.foreground },
  toastText: { color: colors.background, textAlign: 'center', fontWeight: '600' },
});
