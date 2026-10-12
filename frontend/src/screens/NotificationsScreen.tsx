import { useEffect, useState } from "react";
import { View, Text, ScrollView, StyleSheet, ActivityIndicator } from "react-native";
import { apiClient } from "../api/apiClient";
import { Route as RouteIcon, AlertTriangle, CheckCircle2, Siren } from "lucide-react-native";
import { colors, radii } from "../theme/tokens";
import { EmptyState } from "../components/ds/EmptyState";
import { NavBar } from "../components/ds/NavBar";

export type NotificationsState = "default" | "empty";
export type NotificationTone = "warning" | "brand" | "success" | "emergency";

export interface NotificationItem {
  id: string;
  title: string;
  body: string;
  time: string;
  tone: NotificationTone;
  unread: boolean;
}

interface NotificationLogDto {
  id: string;
  notification_type: string;
  title: string;
  body: string;
  status?: string;
  sent_at?: string | null;
}

function toneFor(type: string): NotificationTone {
  switch (type) {
    case "SOS_ALERT":
      return "emergency";
    case "GUARDIAN_ALERT":
    case "AI_ALERT":
    case "LOW_BATTERY":
      return "warning";
    case "SAFE_ARRIVAL":
      return "success";
    default:
      return "brand";
  }
}

function relativeTime(iso?: string | null): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(t).toLocaleDateString();
}

export function mapNotification(n: NotificationLogDto): NotificationItem {
  return {
    id: n.id,
    title: n.title,
    body: n.body,
    time: relativeTime(n.sent_at),
    tone: toneFor(n.notification_type),
    unread: false,
  };
}

export function NotificationsScreen({
  state = "default",
  onBack,
}: {
  state?: NotificationsState;
  onBack?: () => void;
}) {
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [loading, setLoading] = useState(state !== "empty");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (state === "empty") return;
    let cancelled = false;
    setLoading(true);
    apiClient
      .get<NotificationLogDto[]>("/api/v1/notifications/history", { params: { limit: 50 } })
      .then((res) => {
        if (cancelled) return;
        setItems(Array.isArray(res.data) ? res.data.map(mapNotification) : []);
        setFailed(false);
      })
      .catch(() => {
        if (cancelled) return;
        setItems([]);
        setFailed(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [state]);

  const showEmpty = state === "empty" || (!loading && items.length === 0);

  return (
    <View style={styles.screen}>
      <NavBar
        title="Notifications"
        onBack={onBack}
      />

      {loading ? (
        <View style={styles.emptyWrap}>
          <ActivityIndicator color={colors.primary} />
        </View>
      ) : showEmpty ? (
        <View style={styles.emptyWrap}>
          <EmptyState
            title={failed ? "Couldn't load notifications" : "Nothing needs you"}
            body={
              failed
                ? "Check your connection and try again later."
                : "Alerts about your journeys, contacts and nearby reports will appear here."
            }
          />
        </View>
      ) : (
        <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
          <View style={styles.list}>
            {items.map((n: NotificationItem) => {
              const Icon =
                n.tone === "warning"
                  ? AlertTriangle
                  : n.tone === "success"
                  ? CheckCircle2
                  : n.tone === "emergency"
                  ? Siren
                  : RouteIcon;
              const iconColor =
                n.tone === "warning"
                  ? colors.warning
                  : n.tone === "success"
                  ? colors.success
                  : n.tone === "emergency"
                  ? colors.emergency
                  : colors.primary;

              return (
                <View key={n.id} style={[styles.notificationCard, n.unread && styles.unreadCard]}>
                  <View style={[styles.iconWrap, { backgroundColor: `${iconColor}15` }]}>
                    <Icon size={18} color={iconColor} strokeWidth={2} />
                  </View>
                  <View style={styles.textWrap}>
                    <View style={styles.titleRow}>
                      <Text style={styles.cardTitle}>{n.title}</Text>
                      {n.unread ? <View style={styles.unreadDot} /> : null}
                    </View>
                    <Text style={styles.cardBody}>{n.body}</Text>
                    <Text style={styles.cardTime}>{n.time}</Text>
                  </View>
                </View>
              );
            })}
          </View>
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  emptyWrap: { flex: 1, justifyContent: "center" },
  scroll: { flex: 1 },
  scrollContent: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 24 },
  list: { gap: 10 },
  notificationCard: {
    flexDirection: "row",
    gap: 12,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.xl2,
    padding: 16,
  },
  unreadCard: { backgroundColor: `${colors.primary}08`, borderColor: `${colors.primary}30` },
  iconWrap: { width: 40, height: 40, borderRadius: 14, alignItems: "center", justifyContent: "center" },
  textWrap: { flex: 1 },
  titleRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  cardTitle: { fontSize: 15, fontWeight: "600", color: colors.foreground },
  unreadDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.primary },
  cardBody: { fontSize: 13, color: colors.mutedForeground, marginTop: 4, lineHeight: 18 },
  cardTime: { fontSize: 11, color: `${colors.mutedForeground}90`, marginTop: 6 },
});
