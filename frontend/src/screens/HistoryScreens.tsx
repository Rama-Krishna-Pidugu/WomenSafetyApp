import { useState, useEffect, useCallback, useMemo } from "react";
import { View, Text, Pressable, ScrollView, StyleSheet, TextInput, RefreshControl, Linking } from "react-native";
import {
  Siren,
  AlertTriangle,
  Search,
  Download,
  Sparkles,
  Mic,
  Video,
  Route as RouteIcon,
  FileText,
  ChevronRight,
  MapPin,
} from "lucide-react-native";
import { colors, radii } from "../theme/tokens";
import { AppButton } from "../components/ds/AppButton";
import { Badge } from "../components/ds/Badge";
import { Card } from "../components/ds/Card";
import { Chip } from "../components/ds/Chip";
import { EmptyState } from "../components/ds/EmptyState";
import { NavBar } from "../components/ds/NavBar";
import { TimelineItem, type TimelineTone } from "../components/ds/TimelineItem";
import { BottomNav, type TabKey } from "../components/app/BottomNav";
import {
  getIncidents,
  getIncidentById,
  type SOSIncident,
  type SOSLogEntry,
} from "../services/sosOrchestratorService";
import { fetchIncidentHistory, incidentSyncService } from "../services/incidentSyncService";
import { fetchMyReports } from "../services/reportService";
import { apiClient } from "../api/apiClient";
import { API_ENDPOINTS } from "../api/apiEndpoints";
import { auth } from "../services/firebaseConfig";
import {
  EVENT_DISPLAY_CONFIG,
  IncidentEventRecord,
  IncidentEventType,
} from "../data/incidentEvents";
import { fetchIncidentTimeline } from "../data/timelineService";

const STATUS = {
  resolved: { label: "Resolved", tone: "success" as const },
  active:   { label: "Active", tone: "warning" as const },
  safe: { label: "Arrived safely", tone: "success" as const },
  "under-review": { label: "Under review", tone: "warning" as const },
  cancelled: { label: "Cancelled", tone: "neutral" as const },
};

/** Maps local ("resolved") and server ("CREATED", "CLOSED", "ESCALATED"...) statuses onto STATUS. */
function statusFor(raw: string | undefined) {
  const key = (raw ?? "").toLowerCase();
  if (key in STATUS) return STATUS[key as keyof typeof STATUS];
  if (key === "closed") return STATUS.resolved;
  if (key === "created" || key === "escalated") return STATUS.active;
  return STATUS.cancelled;
}

function triggerLabelFor(source: string | undefined): string {
  const key = (source ?? "").toUpperCase();
  if (key === "SHAKE") return "Shake trigger";
  if (key === "VOICE") return "Voice trigger";
  if (key === "WEARABLE") return "Wearable trigger";
  if (key === "AUTOMATIC_THREAT_DETECTION") return "Auto-detected";
  return "Button trigger";
}

type RemoteIncident = {
  clientIncidentId: string;
  source?: string;
  status?: string;
  startedAt: string;
  endedAt?: string | null;
  latitude?: number | null;
  longitude?: number | null;
};

function fromRemote(r: RemoteIncident): SOSIncident {
  const startTime = new Date(r.startedAt).getTime();
  return {
    id: r.clientIncidentId,
    source: (r.source as SOSIncident["source"]) ?? "BUTTON",
    startTime,
    endTime: r.endedAt ? new Date(r.endedAt).getTime() : undefined,
    status: (r.status as SOSIncident["status"]) ?? "resolved",
    location:
      r.latitude != null && r.longitude != null
        ? { lat: r.latitude, lon: r.longitude, timestamp: startTime, accurate: true }
        : null,
    contactsNotified: [],
    timeline: [],
  };
}

/** A phone-local record can lack a fix (GPS was not ready); the server often has one. */
function withRemoteLocation(local: SOSIncident, remote: SOSIncident | undefined): SOSIncident {
  return !local.location && remote?.location ? { ...local, location: remote.location } : local;
}

const FILTERS = ["All", "SOS", "Journeys", "Reports"];

function formatDate(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
}

/** "Today" / "Yesterday" / "12 Oct" section label for a day-grouped list. */
function dayLabel(ts: number): string {
  const startOfDay = (t: number) => new Date(new Date(t).setHours(0, 0, 0, 0)).getTime();
  const diffDays = Math.round((startOfDay(Date.now()) - startOfDay(ts)) / 86_400_000);
  if (diffDays <= 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return new Date(ts).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: diffDays > 300 ? "numeric" : undefined });
}

function formatDuration(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  return `${h} h ${mins % 60} min`;
}

export type HistoryState = "default" | "empty" | "loading";

type EntryKind = "sos" | "journey" | "report" | "alert";

type HistoryEntry = {
  key: string;
  kind: EntryKind;
  title: string;
  place: string;
  ts: number;
  statusLabel: string;
  tone: "success" | "warning" | "neutral";
  /** Set when a detail screen exists for this entry (SOS / alert incidents). */
  incidentId?: string;
};

const KIND_FILTER: Record<string, EntryKind[]> = {
  All: ["sos", "journey", "report", "alert"],
  SOS: ["sos", "alert"],
  Journeys: ["journey"],
  Reports: ["report"],
};

function kindFromSource(source: string | undefined): EntryKind {
  const key = (source ?? "").toUpperCase();
  if (key === "MANUAL_JOURNEY") return "journey";
  if (key === "MANUAL_REPORT") return "report";
  if (key === "MANUAL_ALERT") return "alert";
  return "sos";
}

function titleCase(raw: string): string {
  return raw
    .toLowerCase()
    .split("_")
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
}

function formatPlace(lat?: number | null, lon?: number | null, name?: string | null): string {
  if (name) return name;
  return lat != null && lon != null ? `${lat.toFixed(4)}, ${lon.toFixed(4)}` : "Location not captured";
}

function journeyStatus(raw: string | undefined): Pick<HistoryEntry, "statusLabel" | "tone"> {
  const key = (raw ?? "").toLowerCase();
  if (/(end|complete|arriv|safe)/.test(key)) return { statusLabel: "Arrived safely", tone: "success" };
  if (/(cancel)/.test(key)) return { statusLabel: "Cancelled", tone: "neutral" };
  if (/(escalat|alert|sos|overdue|late)/.test(key)) return { statusLabel: titleCase(key) || "Alert", tone: "warning" };
  return { statusLabel: key ? titleCase(key) : "In progress", tone: "warning" };
}

function entryFromIncident(inc: SOSIncident, rawSource?: string): HistoryEntry {
  const kind = kindFromSource(rawSource ?? inc.source);
  const st = statusFor(inc.status);
  const label = kind === "journey" ? "Journey" : kind === "report" ? "Report" : kind === "alert" ? "Alert" : null;
  return {
    key: `inc-${inc.id}`,
    kind,
    title: label ?? `SOS — ${triggerLabelFor(rawSource ?? inc.source)}`,
    place: formatPlace(inc.location?.lat, inc.location?.lon),
    ts: inc.startTime,
    statusLabel: st.label,
    tone: st.tone === "success" ? "success" : st.tone === "warning" ? "warning" : "neutral",
    incidentId: inc.id,
  };
}

const KIND_ICON: Record<EntryKind, { Icon: typeof Siren; color: string }> = {
  sos: { Icon: Siren, color: colors.emergency },
  alert: { Icon: AlertTriangle, color: colors.warning },
  journey: { Icon: RouteIcon, color: colors.primary },
  report: { Icon: FileText, color: colors.primary },
};

export function HistoryScreen({
  state = "default",
  onTab,
  onOpen,
  onAssistant,
  onSos,
}: {
  state?: HistoryState;
  onTab?: (t: TabKey) => void;
  onOpen?: (incidentId: string) => void;
  onAssistant?: () => void;
  onSos?: () => void;
}) {
  const [filter, setFilter] = useState("All");
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [serverIssue, setServerIssue] = useState(false);

  const load = useCallback(async () => {
    // Phone-local SOS incidents are always available, even fully offline.
    const local = await getIncidents().catch(() => [] as SOSIncident[]);

    const [incRes, journeyRes, reportRes] = await Promise.allSettled([
      incidentSyncService.fetchUserIncidents(),
      apiClient.get<{ journeys?: any[] }>(API_ENDPOINTS.JOURNEYS),
      fetchMyReports(),
    ]);

    let issue = false;
    const out = new Map<string, HistoryEntry>();

    const journeys = journeyRes.status === "fulfilled" ? journeyRes.value.data?.journeys ?? [] : [];
    const journeyIncidentIds = new Set(journeys.map((j) => j.incident_id).filter(Boolean));
    const remote = incRes.status === "fulfilled" ? incRes.value.incidents : [];
    if (incRes.status === "rejected" || (incRes.status === "fulfilled" && incRes.value.isOffline)) issue = true;

    // Server incidents also patch a location the phone never got.
    const remoteByClientId = new Map(remote.map((r) => [r.clientIncidentId || r.id, r]));
    for (const inc of local) {
      const r = remoteByClientId.get(inc.id);
      const patched =
        !inc.location && r?.latitude != null && r?.longitude != null
          ? { ...inc, location: { lat: r.latitude, lon: r.longitude, timestamp: inc.startTime, accurate: true } }
          : inc;
      out.set(`inc-${inc.id}`, entryFromIncident(patched));
    }
    for (const r of remote) {
      const clientId = r.clientIncidentId || r.id;
      if (out.has(`inc-${clientId}`)) continue;
      // Live-location shares are stored as incident rows too, but they are not safety incidents.
      if (String(r.triggerSource ?? "").toUpperCase() === "LIVE_LOCATION") continue;
      // Journeys create a linked incident row; the journey entry below already represents it.
      if (journeyIncidentIds.has(r.id) || journeyIncidentIds.has(clientId)) continue;
      out.set(
        `inc-${clientId}`,
        entryFromIncident(
          fromRemote({
            clientIncidentId: clientId,
            source: r.triggerSource,
            status: String(r.status ?? "").toLowerCase(),
            startedAt: r.startedAt || r.createdAt,
            endedAt: r.endedAt,
            latitude: r.latitude,
            longitude: r.longitude,
          }),
          r.triggerSource
        )
      );
    }

    if (journeyRes.status === "rejected") issue = true;
    for (const j of journeys) {
      out.set(`journey-${j.id}`, {
        key: `journey-${j.id}`,
        kind: "journey",
        title: "Safe journey",
        place: formatPlace(j.destination?.lat, j.destination?.lng, j.destination?.name),
        ts: new Date(j.started_at ?? j.planned_eta_at ?? Date.now()).getTime(),
        ...journeyStatus(j.status),
      });
    }

    if (reportRes.status === "rejected") issue = true;
    else {
      for (const rep of reportRes.value) {
        const pending = (rep.status ?? "").toUpperCase() === "PENDING";
        out.set(`report-${rep.id}`, {
          key: `report-${rep.id}`,
          kind: "report",
          title: `Report — ${titleCase(rep.report_type)}`,
          place: formatPlace(rep.latitude, rep.longitude, rep.address),
          ts: new Date(rep.created_at ?? Date.now()).getTime(),
          statusLabel: pending ? "Under review" : titleCase(rep.status ?? ""),
          tone: pending ? "warning" : "success",
        });
      }
    }

    setServerIssue(issue);
    setEntries([...out.values()].sort((a, b) => b.ts - a.ts));
  }, []);

  useEffect(() => {
    let alive = true;
    load()
      .catch(() => alive && setServerIssue(true))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [load]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await load().catch(() => setServerIssue(true));
    setRefreshing(false);
  }, [load]);

  const visible = useMemo(() => {
    const kinds = KIND_FILTER[filter] ?? KIND_FILTER.All;
    const q = query.trim().toLowerCase();
    return entries.filter(
      (e) =>
        kinds.includes(e.kind) &&
        (!q || `${e.title} ${e.place} ${e.statusLabel} ${formatDate(e.ts)}`.toLowerCase().includes(q))
    );
  }, [entries, filter, query]);

  const groups = useMemo(() => {
    const out: { label: string; items: HistoryEntry[] }[] = [];
    for (const e of visible) {
      const label = dayLabel(e.ts);
      const last = out[out.length - 1];
      if (last && last.label === label) last.items.push(e);
      else out.push({ label, items: [e] });
    }
    return out;
  }, [visible]);

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Text style={styles.headerTitle}>History</Text>
        <Text style={styles.headerSub}>Every journey, alert and report — kept only on your account.</Text>
      </View>

      {serverIssue && !loading && (
        <Pressable onPress={onRefresh} style={styles.syncWarningBanner} accessibilityRole="button">
          <AlertTriangle size={15} color={colors.warning} />
          <Text style={styles.syncWarningText}>
            Couldn't reach the server — showing what's saved on this phone. Tap to retry.
          </Text>
        </Pressable>
      )}

      {state !== "empty" ? (
        <>
          <View style={styles.searchWrap}>
            <View style={styles.searchBar}>
              <Search size={17} color={colors.mutedForeground} />
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder="Search history"
                placeholderTextColor={colors.mutedForeground}
                style={styles.searchInput}
                returnKeyType="search"
                autoCorrect={false}
              />
            </View>
          </View>
          <View style={styles.filtersRow}>
            {FILTERS.map((f) => (
              <Chip key={f} active={filter === f} onPress={() => setFilter(f)}>
                {f}
              </Chip>
            ))}
          </View>
        </>
      ) : null}

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      >
        {state === "empty" ? (
          <EmptyState
            title="Nothing here yet"
            body="Your journeys, alerts and reports will appear here as a simple timeline."
          />
        ) : loading ? (
          <Text style={styles.loadingText}>Loading your history…</Text>
        ) : visible.length === 0 ? (
          <EmptyState
            title={entries.length === 0 ? "Nothing here yet" : "No matches"}
            body={
              entries.length === 0
                ? "Your SOS alerts, journeys and reports will appear here as a simple timeline."
                : "Try a different filter or search term."
            }
          />
        ) : (
          <View style={styles.listSection}>
            {groups.map((g) => (
              <View key={g.label}>
                <Text style={styles.monthHeader}>{g.label}</Text>
                <View style={styles.groupCard}>
                  {g.items.map((e, i) => {
                    const { Icon, color } = KIND_ICON[e.kind];
                    const row = (
                      <>
                        <View style={[styles.incidentIconWrap, { backgroundColor: `${color}1A` }]}>
                          <Icon size={19} color={color} />
                        </View>
                        <View style={styles.incidentTextWrap}>
                          <Text style={styles.incidentTitle} numberOfLines={1}>{e.title}</Text>
                          <Text style={styles.incidentPlace} numberOfLines={1}>{e.place}</Text>
                        </View>
                        <View style={styles.rowRight}>
                          <Text style={styles.incidentTime}>{formatTime(e.ts)}</Text>
                          <Badge tone={e.tone as any}>{e.statusLabel}</Badge>
                        </View>
                        {e.incidentId ? <ChevronRight size={18} color={colors.mutedForeground} /> : null}
                      </>
                    );
                    const rowStyle = [styles.incidentRow, i > 0 && styles.rowDivider];
                    return e.incidentId ? (
                      <Pressable
                        key={e.key}
                        onPress={() => onOpen?.(e.incidentId!)}
                        style={({ pressed }) => [...rowStyle, pressed && styles.rowPressed]}
                        accessibilityRole="button"
                        accessibilityLabel={`${e.title}, ${e.statusLabel}, ${e.place}`}
                      >
                        {row}
                      </Pressable>
                    ) : (
                      <View key={e.key} style={rowStyle}>
                        {row}
                      </View>
                    );
                  })}
                </View>
              </View>
            ))}
          </View>
        )}
      </ScrollView>

      <BottomNav active="history" onSelect={onTab} onAssistant={onAssistant} onSos={onSos} />
    </View>
  );
}


const STEP_LABELS: Record<string, { title: string; tone: TimelineTone }> = {
  SOS_TRIGGERED: { title: "SOS triggered", tone: "emergency" },
  SOS_ACTIVATED: { title: "SOS activated", tone: "emergency" },
  SOS_CANCELLED: { title: "SOS cancelled", tone: "warning" },
  CONTACTS_NOTIFIED: { title: "Emergency contacts notified", tone: "brand" },
  LOCATION_ACQUIRED: { title: "Location acquired", tone: "brand" },
  SMS_SENT: { title: "Contacts notified", tone: "brand" },
  SMS_SKIPPED: { title: "No contacts configured", tone: "warning" },
  CALL_PLACED: { title: "Call placed to primary contact", tone: "brand" },
  LIVE_TRACKING_STARTED: { title: "Live location tracking started", tone: "brand" },
  LIVE_TRACKING_FAILED: { title: "Live location tracking failed", tone: "warning" },
  LOCATION_UPDATE: { title: "Location updated", tone: "brand" },
  AUDIO_STARTED: { title: "Audio recording started", tone: "brand" },
  AUDIO_STOPPED: { title: "Audio evidence saved", tone: "success" },
  PHOTO_CAPTURED: { title: "Photo evidence captured", tone: "brand" },
  VIDEO_STARTED: { title: "Video recording started", tone: "brand" },
  VIDEO_STOPPED: { title: "Video evidence saved", tone: "success" },
  SOS_ENDED: { title: "Emergency ended", tone: "success" },
  AI_WARNING: { title: "AI Pre-Warning Triggered", tone: "warning" },
  AI_RISK_DETECTED: { title: "AI Threat Detected", tone: "warning" },
};

function describeTimelineStep(entry: SOSLogEntry | IncidentEventRecord): { time: string; title: string; detail?: string; tone: TimelineTone } {
  if ("event_type" in entry) {
    const cfg = EVENT_DISPLAY_CONFIG[entry.event_type as IncidentEventType] ?? {
      title: entry.title || entry.event_type,
      tone: "brand" as const,
    };
    const timeStr = entry.created_at
      ? formatTime(new Date(entry.created_at).getTime())
      : "";
    return {
      time: timeStr,
      title: entry.title || cfg.title,
      detail: entry.description ?? (entry.metadata ? JSON.stringify(entry.metadata) : undefined),
      tone: cfg.tone as TimelineTone,
    };
  }

  const label = STEP_LABELS[entry.step] ?? { title: entry.step, tone: "brand" as const };
  let detail: string | undefined;
  if (entry.step === "SMS_SENT" && Array.isArray(entry.data?.numbers)) {
    detail = `Sent to ${(entry.data!.numbers as string[]).length} contact(s).`;
  } else if (entry.step === "LOCATION_ACQUIRED" || entry.step === "LOCATION_UPDATE") {
    const lat = entry.data?.lat;
    const lon = entry.data?.lon;
    if (typeof lat === "number" && typeof lon === "number") {
      detail = `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
    }
  } else if (entry.step === "AUDIO_STARTED") {
    detail = "Continuous audio recording active.";
  } else if (entry.step === "AUDIO_STOPPED") {
    const dur = entry.data?.durationSeconds;
    const seal = entry.data?.tamperSeal;
    detail = `Saved ${dur ? `${dur}s audio clip` : "audio evidence"}${seal ? ` · ${seal}` : ""}.`;
  } else if (entry.step === "PHOTO_CAPTURED") {
    const count = entry.data?.count || 2;
    const hash = (entry.data?.frontSha256 as string) || (entry.data?.frontSeal as string);
    const shortHash = hash ? (hash.startsWith("seal:") ? hash : `SHA-256: ${hash.slice(0, 8)}…${hash.slice(-4)}`) : "";
    const upload = entry.data?.uploadStatus === "UPLOADED" ? "Uploaded to cloud" : "Saved locally (Upload: Pending)";
    detail = `Auto-captured ${count} photos of surroundings${shortHash ? ` · ${shortHash}` : ""} · Status: ${upload}.`;
  } else if (entry.step === "VIDEO_STARTED") {
    detail = "Continuous video recording active · Status: Saved locally (Upload: Pending).";
  } else if (entry.step === "VIDEO_STOPPED") {
    const dur = entry.data?.durationSeconds;
    const hash = entry.data?.sha256 as string;
    const shortHash = hash ? `SHA-256: ${hash.slice(0, 8)}…${hash.slice(-4)}` : "";
    detail = `Saved ${dur ? `${dur}s video clip` : "video recording"}${shortHash ? ` · ${shortHash}` : ""} · Status: Saved locally.`;
  } else if (entry.step === "SOS_ENDED" && typeof entry.data?.status === "string") {
    detail = `Marked as ${entry.data.status}.`;
  } else if (
    (entry.step === "AI_WARNING" || entry.step === "AI_RISK_DETECTED") &&
    typeof entry.data?.detail === "string"
  ) {
    detail = entry.data.detail;
  }
  return { time: formatTime(entry.timestamp), title: label.title, detail, tone: label.tone };
}

export function IncidentDetailScreen({
  incidentId,
  id,
  onBack,
  onOpenTimeline,
}: {
  incidentId?: string;
  id?: string;
  onBack?: () => void;
  onOpenTimeline?: () => void;
}) {
  const [incident, setIncident] = useState<SOSIncident | null | undefined>(undefined);
  const [timelineEvents, setTimelineEvents] = useState<IncidentEventRecord[]>([]);

  useEffect(() => {
    if (!incidentId) {
      setIncident(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const local = await getIncidentById(incidentId).catch(() => undefined);
      if (cancelled) return;
      if (local) setIncident(local);
      // Server copy: the only source for incidents made on another device / after a reinstall,
      // and it fills in a location the phone never got.
      const remote = await fetchIncidentHistory()
        .then((list: RemoteIncident[]) => list.find((r) => r.clientIncidentId === incidentId || (r as any).id === incidentId))
        .catch(() => undefined);
      if (cancelled) return;
      if (!local) setIncident(remote ? fromRemote(remote) : null);
      else if (!local.location && remote) setIncident(withRemoteLocation(local, fromRemote(remote)));
    })();

    fetchIncidentTimeline(incidentId)
      .then(setTimelineEvents)
      .catch(() => setTimelineEvents([]));
    return () => {
      cancelled = true;
    };
  }, [incidentId]);

  if (incident === undefined) {
    return (
      <View style={styles.screen}>
        <NavBar title="Incident details" onBack={onBack} />
      </View>
    );
  }

  if (incident === null) {
    return (
      <View style={styles.screen}>
        <NavBar title="Incident details" onBack={onBack} />
        <View style={styles.scrollContent}>
          <Text style={styles.detailHeaderTitle}>Incident not found</Text>
        </View>
      </View>
    );
  }

  const st = statusFor(incident.status);
  const detailTitle = entryFromIncident(incident).title;
  const locText = incident.location
    ? `${incident.location.lat.toFixed(4)}, ${incident.location.lon.toFixed(4)}`
    : "Location not captured";

  const displayTimeline =
    incident.timeline && incident.timeline.length > 0
      ? incident.timeline
      : timelineEvents;

  const heroEntry = entryFromIncident(incident);
  const { Icon: HeroIcon, color: heroColor } = KIND_ICON[heroEntry.kind];
  const mapsUrl = incident.location
    ? `https://www.google.com/maps/search/?api=1&query=${incident.location.lat},${incident.location.lon}`
    : null;
  const facts: { label: string; value: string }[] = [
    { label: "Started", value: `${formatDate(incident.startTime)}, ${formatTime(incident.startTime)}` },
    ...(incident.endTime
      ? [
          { label: "Ended", value: `${formatDate(incident.endTime)}, ${formatTime(incident.endTime)}` },
          { label: "Duration", value: formatDuration(incident.endTime - incident.startTime) },
        ]
      : []),
    { label: "Triggered by", value: triggerLabelFor(incident.source).replace(" trigger", "") },
    { label: "Location", value: locText },
    { label: "Events", value: String(displayTimeline.length) },
  ];

  return (
    <View style={styles.screen}>
      <NavBar title="Incident details" onBack={onBack} />

      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
        <View style={styles.heroCard}>
          <View style={[styles.heroIcon, { backgroundColor: `${heroColor}1A` }]}>
            <HeroIcon size={26} color={heroColor} />
          </View>
          <Text style={styles.detailHeaderTitle}>{detailTitle}</Text>
          <Text style={styles.detailHeaderSub}>
            {formatDate(incident.startTime)} · {formatTime(incident.startTime)}
          </Text>
          <View style={styles.badgeWrap}>
            <Badge tone={st.tone as any}>{st.label}</Badge>
          </View>
        </View>

        <Card style={styles.sectionCard}>
          {facts.map((f, i) => (
            <View key={f.label} style={[styles.factRow, i > 0 && styles.rowDivider]}>
              <Text style={styles.factLabel}>{f.label}</Text>
              <Text style={styles.factValue}>{f.value}</Text>
            </View>
          ))}
          {mapsUrl ? (
            <Pressable
              onPress={() => void Linking.openURL(mapsUrl).catch(() => undefined)}
              style={[styles.factRow, styles.rowDivider]}
              accessibilityRole="link"
              accessibilityLabel="Open this location in Maps"
            >
              <View style={styles.mapLinkLeft}>
                <MapPin size={16} color={colors.primary} />
                <Text style={styles.mapLinkText}>Open in Maps</Text>
              </View>
              <ChevronRight size={18} color={colors.mutedForeground} />
            </Pressable>
          ) : null}
        </Card>

        {onOpenTimeline && (
          <AppButton variant="secondary" onPress={onOpenTimeline} style={{ marginBottom: 12 }}>
            View full timeline
          </AppButton>
        )}

        <Text style={styles.sectionHeading}>WHAT HAPPENED</Text>
        <Card style={styles.sectionCard}>
          {displayTimeline.length === 0 ? (
            <Text style={styles.aiBullet}>No timeline events were recorded for this incident.</Text>
          ) : null}
          {displayTimeline.map((entry, i) => {
            const step = describeTimelineStep(entry);
            const keyStr = "step" in entry ? `${entry.step}-${entry.timestamp}-${i}` : `${entry.id}-${entry.created_at}-${i}`;
            return (
              <TimelineItem
                key={keyStr}
                time={step.time}
                title={step.title}
                detail={step.detail}
                tone={step.tone}
                last={i === displayTimeline.length - 1}
              />
            );
          })}
        </Card>

        {incident.contactsNotified && incident.contactsNotified.length > 0 && (
          <>
            <Text style={styles.sectionHeading}>CONTACTS NOTIFIED</Text>
            <Card style={styles.sectionCard}>
              {incident.contactsNotified.map((phone) => (
                <Text key={phone} style={styles.aiBullet}>• {phone}</Text>
              ))}
            </Card>
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  header: { paddingHorizontal: 20, paddingTop: 16, paddingBottom: 12 },
  headerTitle: { fontSize: 28, fontWeight: "700", color: colors.foreground, letterSpacing: -0.3 },
  headerSub: { fontSize: 15, color: colors.mutedForeground, marginTop: 4 },
  syncWarningBanner: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: `${colors.warning}15`,
    borderColor: `${colors.warning}40`,
    borderWidth: 1,
    borderRadius: 12,
    marginHorizontal: 20,
    marginBottom: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
  },
  syncWarningText: {
    fontSize: 13,
    color: colors.warning,
    fontWeight: "500",
  },
  searchWrap: { paddingHorizontal: 20, marginBottom: 8 },
  searchBar: {
    flexDirection: "row",
    alignItems: "center",
    height: 48,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 16,
    paddingHorizontal: 14,
    gap: 10,
  },
  searchText: { fontSize: 15, color: colors.mutedForeground },
  searchInput: { flex: 1, fontSize: 15, color: colors.foreground, paddingVertical: 0 },
  loadingText: { fontSize: 15, color: colors.mutedForeground, textAlign: "center", marginTop: 32 },
  filtersRow: { flexDirection: "row", gap: 8, paddingHorizontal: 20, paddingVertical: 8 },
  scroll: { flex: 1 },
  scrollContent: { paddingHorizontal: 20, paddingBottom: 24 },
  listSection: { gap: 18, marginTop: 8 },
  monthHeader: { fontSize: 13, fontWeight: "700", color: colors.mutedForeground, letterSpacing: 0.4, marginBottom: 8, marginLeft: 4 },
  groupCard: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.xl2,
    overflow: "hidden",
  },
  incidentRow: { flexDirection: "row", alignItems: "center", paddingHorizontal: 14, paddingVertical: 14, gap: 12 },
  rowDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  rowPressed: { backgroundColor: colors.surface },
  incidentIconWrap: { width: 42, height: 42, borderRadius: 21, alignItems: "center", justifyContent: "center" },
  incidentTextWrap: { flex: 1, minWidth: 0 },
  rowRight: { alignItems: "flex-end", gap: 4 },
  incidentTitle: { fontSize: 15, fontWeight: "600", color: colors.foreground, letterSpacing: -0.15 },
  incidentPlace: { fontSize: 13, color: colors.mutedForeground, marginTop: 2 },
  incidentTime: { fontSize: 12, color: colors.mutedForeground },
  badgeWrap: { marginTop: 10, alignSelf: "center" },
  heroCard: {
    alignItems: "center",
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.xl3,
    paddingVertical: 22,
    paddingHorizontal: 16,
    marginTop: 8,
    marginBottom: 14,
  },
  heroIcon: { width: 60, height: 60, borderRadius: 30, alignItems: "center", justifyContent: "center", marginBottom: 12 },
  detailHeaderTitle: { fontSize: 22, fontWeight: "700", color: colors.foreground, textAlign: "center" },
  detailHeaderSub: { fontSize: 14, color: colors.mutedForeground, marginTop: 4, textAlign: "center" },
  sectionCard: { padding: 4, paddingHorizontal: 16, marginBottom: 14 },
  factRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 13, gap: 16 },
  factLabel: { fontSize: 14, color: colors.mutedForeground },
  factValue: { fontSize: 14, fontWeight: "600", color: colors.foreground, flexShrink: 1, textAlign: "right" },
  mapLinkLeft: { flexDirection: "row", alignItems: "center", gap: 8 },
  mapLinkText: { fontSize: 14, fontWeight: "600", color: colors.primary },
  aiBullet: { fontSize: 13, color: colors.mutedForeground, marginTop: 4, lineHeight: 18 },
  sectionHeading: { fontSize: 13, fontWeight: "700", color: colors.mutedForeground, letterSpacing: 0.5, marginTop: 12, marginBottom: 8 },
});

