import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react-native';

jest.mock('../../../api/apiClient', () => ({ apiClient: { get: jest.fn() } }));
jest.mock('../../../components/app/LiveTrackingMapView', () => ({ LiveTrackingMapView: () => null }));

import { apiClient } from '../../../api/apiClient';
import { timelineApi, type TimelineEvent } from '../timelineApi';
import { buildRows, dayLabel, distanceMeters, formatDuration } from '../timelineModel';
import { IncidentTimelineScreen } from '../IncidentTimelineScreen';

const get = (apiClient as unknown as { get: jest.Mock }).get;
beforeEach(() => get.mockReset());
afterEach(cleanup);

const ev = (id: string, eventType: string, at: string, severity = 'INFO'): TimelineEvent => ({
  id, eventType, source: 'SOS', severity, serverTimestamp: at,
});
const CATS = { SOS_ACTIVATED: 'sos', LOCATION_UPDATED: 'location', CALL_INITIATED: 'call', AUDIO_UPLOADED: 'recording' } as const;

const SUMMARY = {
  incident_id: 'i1', status: 'ACTIVE', response_status: 'contacts_notified', sos_time: '2030-01-01T10:00:00Z',
  first_event_at: null, last_event_at: null, duration_seconds: 125,
  counts: { events: 4, gps_points: 2, calls: 1, messages: 0, recordings: { audio: 1, video: 0, photo: 0 },
    by_category: { sos: 1, location: 0, call: 1, message: 0, recording: 1, response: 0, journey: 0, other: 0 } },
  gps: { points: 2, first_at: null, last_at: null },
  categories: CATS,
};
const EVENTS = [
  ev('1', 'SOS_ACTIVATED', '2030-01-01T10:00:00Z', 'CRITICAL'),
  ev('2', 'CALL_INITIATED', '2030-01-01T10:01:00Z'),
  ev('3', 'AUDIO_UPLOADED', '2030-01-01T10:02:00Z'),
];
const POINTS = [
  { id: 'a', latitude: 12.97, longitude: 77.59, timestamp: '2030-01-01T10:00:00Z' },
  { id: 'b', latitude: 12.98, longitude: 77.6, timestamp: '2030-01-01T10:02:00Z' },
];

function mockOk() {
  get.mockImplementation(async (url: string) => {
    if (url.endsWith('/timeline')) return { data: EVENTS };
    if (url.endsWith('/summary')) return { data: SUMMARY };
    return { data: POINTS };
  });
}

describe('timelineModel', () => {
  it('collapses consecutive location events and filters by category', () => {
    const events = [
      ev('1', 'SOS_ACTIVATED', 'a'), ev('2', 'LOCATION_UPDATED', 'b'),
      ev('3', 'LOCATION_UPDATED', 'c'), ev('4', 'LOCATION_UPDATED', 'd'), ev('5', 'CALL_INITIATED', 'e'),
    ];
    const rows = buildRows(events, CATS, 'all');
    expect(rows.map((r) => r.title)).toEqual(['SOS activated', 'Location updates (3)', 'Emergency call placed']);
    expect(buildRows(events, CATS, 'call')).toHaveLength(1);
  });

  it('formats helpers', () => {
    expect(formatDuration(125)).toBe('2 min');
    expect(formatDuration(30)).toBe('30 sec');
    const noon = new Date(2030, 0, 1, 12);
    expect(dayLabel(noon.toISOString(), new Date(2030, 0, 1, 20))).toBe('Today');
    expect(dayLabel(noon.toISOString(), new Date(2030, 0, 2, 9))).toBe('Yesterday');
    expect(distanceMeters(POINTS)).toBeGreaterThan(1000);
  });
});

describe('timelineApi', () => {
  it('pages the GPS trail until a short page', async () => {
    const page = Array.from({ length: 500 }, (_, i) => ({ id: String(i) }));
    get.mockResolvedValueOnce({ data: page }).mockResolvedValueOnce({ data: [{ id: 'z' }] });
    expect(await timelineApi.locations('i 1')).toHaveLength(501);
    expect(get).toHaveBeenLastCalledWith('/api/v1/incidents/i%201/locations', { params: { limit: 500, offset: 500 } });
  });
});

describe('IncidentTimelineScreen', () => {
  it('shows loading, then summary, events and trail', async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => (open = r));
    get.mockImplementation(async (url: string) => {
      await gate;
      if (url.endsWith('/timeline')) return { data: EVENTS };
      if (url.endsWith('/summary')) return { data: SUMMARY };
      return { data: POINTS };
    });
    await render(<IncidentTimelineScreen incidentId="i1" />);
    expect(screen.getByText('Loading the timeline...')).toBeTruthy();
    await act(async () => open());
    await waitFor(() => expect(screen.getByText('SOS activated')).toBeTruthy());
    expect(screen.getByText('Contacts notified')).toBeTruthy();
    expect(screen.getByText('Emergency call placed')).toBeTruthy();
    expect(screen.getByText(/2 location points/)).toBeTruthy();
  });

  it('filters by chip', async () => {
    mockOk();
    await render(<IncidentTimelineScreen incidentId="i1" />);
    await waitFor(() => expect(screen.getByText('SOS activated')).toBeTruthy());
    await act(async () => fireEvent.press(screen.getByText('Calls 1')));
    expect(screen.queryByText('SOS activated')).toBeNull();
    expect(screen.getByText('Emergency call placed')).toBeTruthy();
  });

  it('opens recordings only when a handler is given', async () => {
    mockOk();
    const open = jest.fn();
    await render(<IncidentTimelineScreen incidentId="i1" onOpenRecordings={open} />);
    await waitFor(() => expect(screen.getByText('Open My Recordings')).toBeTruthy());
    await act(async () => fireEvent.press(screen.getByText('Open My Recordings')));
    expect(open).toHaveBeenCalled();
  });

  it('shows an error with retry and an empty state', async () => {
    get.mockRejectedValue(new Error('x'));
    await render(<IncidentTimelineScreen incidentId="i1" />);
    await waitFor(() => expect(screen.getByText('Could not load timeline')).toBeTruthy());
    get.mockReset();
    get.mockImplementation(async (url: string) => ({ data: url.endsWith('/summary') ? SUMMARY : [] }));
    await act(async () => fireEvent.press(screen.getByText('Try again')));
    await waitFor(() => expect(screen.getByText('Nothing recorded yet')).toBeTruthy());
  });
});
