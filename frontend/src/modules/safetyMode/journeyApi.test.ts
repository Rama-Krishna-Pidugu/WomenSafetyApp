const mockStore: Record<string, string> = {};
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (k: string) => (k in mockStore ? mockStore[k] : null)),
    setItem: jest.fn(async (k: string, v: string) => {
      mockStore[k] = v;
    }),
  },
}));
jest.mock('../../api/apiClient', () => ({ apiClient: { post: jest.fn() } }));

import { apiClient } from '../../api/apiClient';
import { API_ENDPOINTS } from '../../api/apiEndpoints';
import { journeyApi, flushJourneyQueue, getQueuedCount, JOURNEY_QUEUE_KEY } from './journeyApi';
import { BehaviorUploader } from './behaviorUploader';

const post = apiClient.post as jest.Mock;
const networkError = new Error('Network Error');

beforeEach(() => {
  Object.keys(mockStore).forEach((k) => delete mockStore[k]);
  post.mockReset();
});

describe('journeyApi', () => {
  it('uses the contract paths', async () => {
    post.mockResolvedValue({ data: {} });
    await journeyApi.event('j1', { type: 'JOURNEY_CHECKIN_OK' });
    await journeyApi.escalate('j1', { stage: 2, reason: 'r' });
    await journeyApi.end('j1', { status: 'ARRIVED' });
    await journeyApi.ping('j1', { lat: 1, lng: 2 });
    await journeyApi.behavior([{ signal: 'RUNNING' }]);
    const urls = post.mock.calls.map((c) => c[0]);
    expect(urls).toEqual(
      expect.arrayContaining([
        '/api/v1/journeys/j1/events',
        '/api/v1/journeys/j1/escalate',
        '/api/v1/journeys/j1/end',
        '/api/v1/journeys/j1/ping',
        API_ENDPOINTS.BEHAVIOR_EVENTS,
      ])
    );
    const ev = post.mock.calls.find((c) => c[0].endsWith('/events'))![1];
    expect(ev.client_event_id).toBeTruthy();
    expect(ev.occurred_at).toBeTruthy();
  });

  it('queues retryable failures offline and replays them in order', async () => {
    post.mockRejectedValue(networkError);
    await journeyApi.event('j1', { type: 'JOURNEY_GPS_LOST', client_event_id: 'a' });
    await journeyApi.end('j1', { status: 'CANCELLED' });
    expect(await getQueuedCount()).toBe(2);

    post.mockReset();
    post.mockResolvedValue({ data: {} });
    expect(await flushJourneyQueue()).toBe(2);
    expect(post.mock.calls.map((c) => c[0])).toEqual(['/api/v1/journeys/j1/events', '/api/v1/journeys/j1/end']);
    expect(JSON.parse(mockStore[JOURNEY_QUEUE_KEY])).toEqual([]);
  });

  it('stops replaying at the first failure and keeps the rest', async () => {
    post.mockRejectedValue(networkError);
    await journeyApi.event('j1', { type: 'A' });
    await journeyApi.event('j1', { type: 'B' });
    expect(await flushJourneyQueue()).toBe(0);
    expect(await getQueuedCount()).toBe(2);
  });

  it('drops permanently rejected 4xx calls instead of queueing', async () => {
    post.mockRejectedValue({ response: { status: 422 } });
    await journeyApi.event('j1', { type: 'BAD' });
    expect(await getQueuedCount()).toBe(0);
  });

  it('does not queue pings', async () => {
    post.mockRejectedValue(networkError);
    expect(await journeyApi.ping('j1', { lat: 1, lng: 2 })).toBeNull();
    expect(await getQueuedCount()).toBe(0);
  });

  it('start returns null and queues when offline', async () => {
    post.mockRejectedValue(networkError);
    const res = await journeyApi.start({
      id: 'j1',
      destination: { lat: 1, lng: 2 },
      origin: { lat: 0, lng: 0 },
      route: [
        [0, 0],
        [1, 2],
      ],
      planned_eta_at: new Date().toISOString(),
    });
    expect(res).toBeNull();
    expect(await getQueuedCount()).toBe(1);
  });
});

describe('BehaviorUploader', () => {
  it('batches events (max 100 per request) and tags journey ids', async () => {
    post.mockResolvedValue({ data: {} });
    const u = new BehaviorUploader('j9');
    for (let i = 0; i < 5; i++) u.add({ signal: 'RUNNING' });
    expect(post).not.toHaveBeenCalled();
    await u.stop();
    expect(post).toHaveBeenCalledTimes(1);
    const body = post.mock.calls[0][1];
    expect(body.events).toHaveLength(5);
    expect(body.events[0]).toMatchObject({ signal: 'RUNNING', journey_id: 'j9' });
    expect(body.events[0].client_event_id).toBeTruthy();
  });
});
