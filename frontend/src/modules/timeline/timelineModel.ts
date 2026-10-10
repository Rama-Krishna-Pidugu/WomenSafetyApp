import type { GpsPoint, TimelineCategory, TimelineEvent, TimelineSummary } from './timelineApi';

export type FilterKey = 'all' | 'sos' | 'location' | 'call' | 'message' | 'recording' | 'response';

export const FILTERS: Array<{ key: FilterKey; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'sos', label: 'SOS' },
  { key: 'location', label: 'Location' },
  { key: 'call', label: 'Calls' },
  { key: 'message', label: 'Messages' },
  { key: 'recording', label: 'Recordings' },
  { key: 'response', label: 'Response' },
];

export const RESPONSE_LABEL: Record<string, string> = {
  active: 'SOS active',
  contacts_notified: 'Contacts notified',
  contact_acknowledged: 'A contact is responding',
  escalated: 'Escalated',
  team_acknowledged: 'Safety team has seen it',
  team_dispatched: 'Help dispatched',
  resolved: 'Resolved',
  cancelled: 'Cancelled',
  unknown: 'No response yet',
};

/** Categories come from the server (backend/app/services/timeline_categories.py) via the summary. */
export function categoryOf(e: TimelineEvent, map: Record<string, TimelineCategory> = {}): TimelineCategory {
  return map[e.eventType] ?? 'other';
}

const SENTENCE: Record<string, string> = {
  INCIDENT_CREATED: 'Emergency started',
  SOS_TRIGGERED: 'SOS button pressed',
  SOS_ACTIVATED: 'SOS activated',
  SOS_CANCELLED: 'SOS cancelled',
  SOS_ESCALATED: 'SOS escalated',
  CALL_INITIATED: 'Emergency call placed',
  EMERGENCY_CALL_INITIATED: 'Emergency call placed',
  SMS_SENT: 'Message sent to your contacts',
  EMERGENCY_SMS_SENT: 'Message sent to your contacts',
  CONTACTS_NOTIFIED: 'Trusted contacts notified',
  EMERGENCY_CONTACT_ACKNOWLEDGED: 'A trusted contact is responding',
  AUDIO_RECORDING_STARTED: 'Audio recording started',
  AUDIO_RECORDING_STOPPED: 'Audio recording stopped',
  AUDIO_UPLOADED: 'Audio saved securely',
  VIDEO_RECORDING_STARTED: 'Video recording started',
  VIDEO_RECORDING_STOPPED: 'Video recording stopped',
  VIDEO_UPLOADED: 'Video saved securely',
  PHOTO_CAPTURED: 'Photo captured',
  EVIDENCE_UPLOAD_FAILED: 'A recording could not be saved yet',
  LIVE_SHARING_STARTED: 'Live location sharing started',
  LIVE_SHARING_STOPPED: 'Live location sharing stopped',
  INCIDENT_ACTIVE: 'Incident marked active',
  INCIDENT_ESCALATED: 'Incident escalated',
  INCIDENT_RESOLVED: 'Incident resolved',
  INCIDENT_CLOSED: 'Incident closed',
  INCIDENT_CANCELLED: 'Incident cancelled',
  TEAM_ACKNOWLEDGED: 'Safety team has seen your emergency',
  TEAM_DISPATCHED: 'Safety team dispatched help',
  TEAM_RESOLVED: 'Safety team marked this resolved',
};

export function sentence(e: TimelineEvent): string {
  return (
    SENTENCE[e.eventType] ??
    e.title ??
    e.eventType.toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())
  );
}

export type Tone = 'brand' | 'success' | 'warning' | 'emergency';

export function toneOf(category: TimelineCategory, severity?: string): Tone {
  if (category === 'sos' || severity === 'CRITICAL') return 'emergency';
  if (category === 'response') return 'success';
  if (category === 'recording' || severity === 'HIGH' || severity === 'MEDIUM') return 'warning';
  return 'brand';
}

export interface Row {
  key: string;
  at: string;
  category: TimelineCategory;
  title: string;
  tone: Tone;
  count: number;
}

/** Filters, then folds runs of consecutive location events into one "Location updates (n)" row. */
export function buildRows(
  events: TimelineEvent[],
  categories: Record<string, TimelineCategory>,
  filter: FilterKey,
): Row[] {
  const rows: Row[] = [];
  for (const e of events) {
    const category = categoryOf(e, categories);
    if (filter !== 'all' && category !== filter) continue;
    const at = e.serverTimestamp || e.createdAt || '';
    const last = rows[rows.length - 1];
    if (category === 'location' && last?.category === 'location') {
      last.count += 1;
      last.title = `Location updates (${last.count})`;
      continue;
    }
    rows.push({ key: e.id, at, category, title: sentence(e), tone: toneOf(category, e.severity), count: 1 });
  }
  return rows;
}

export function dayLabel(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Unknown date';
  if (d.toDateString() === now.toDateString()) return 'Today';
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' });
}

export function timeLabel(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds || 0));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h) return `${h} h ${m % 60} min`;
  return m ? `${m} min` : `${s} sec`;
}

export function distanceMeters(points: Array<Pick<GpsPoint, 'latitude' | 'longitude'>>): number {
  const R = 6371000;
  const rad = (x: number) => (x * Math.PI) / 180;
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const dLat = rad(b.latitude - a.latitude);
    const dLon = rad(b.longitude - a.longitude);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
    total += 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  return total;
}

export function formatDistance(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
}

export function recordingsText(r: TimelineSummary['counts']['recordings']): string {
  const parts = [
    r.audio && `${r.audio} audio`,
    r.video && `${r.video} video`,
    r.photo && `${r.photo} photo${r.photo > 1 ? 's' : ''}`,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'None';
}
