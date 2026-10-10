jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: { getItem: jest.fn(async () => null), setItem: jest.fn(async () => undefined) },
}));
jest.mock('../../api/apiClient', () => ({ apiClient: { post: jest.fn() } }));
jest.mock('../privacy/safetyPhotoCapture', () => ({
  startSafetyPhotoCapture: jest.fn(),
  stopSafetyPhotoCapture: jest.fn(),
}));
jest.mock('../../services/sosOrchestratorService', () => ({ getActiveIncidentId: () => 'sos-9' }));

import { apiClient } from '../../api/apiClient';
import { journeyApi } from './journeyApi';
import { startSafetyPhotoCapture, stopSafetyPhotoCapture } from '../privacy/safetyPhotoCapture';

const post = apiClient.post as jest.Mock;
beforeEach(() => {
  post.mockReset();
  (startSafetyPhotoCapture as jest.Mock).mockClear();
  (stopSafetyPhotoCapture as jest.Mock).mockClear();
});

describe('journeyApi stage-3 escalation', () => {
  it('sends the SOS incident id and starts capture when the photo window opens', async () => {
    post.mockResolvedValue({ data: { photo_window: { incident_id: 'sos-9', expires_at: 'x' } } });
    await journeyApi.escalate('j1', { stage: 3, reason: 'r' });
    expect(post).toHaveBeenCalledWith(
      '/api/v1/journeys/j1/escalate',
      expect.objectContaining({ stage: 3, incident_id: 'sos-9' })
    );
    expect(startSafetyPhotoCapture).toHaveBeenCalledWith('sos-9');
  });

  it('does not capture for stage 2 or when no window is returned', async () => {
    post.mockResolvedValue({ data: { photo_window: null } });
    await journeyApi.escalate('j1', { stage: 2, reason: 'r' });
    await journeyApi.escalate('j1', { stage: 3, reason: 'r' });
    expect(startSafetyPhotoCapture).not.toHaveBeenCalled();
  });

  it('stops capture when the journey ends (not when it ends as SOS)', async () => {
    post.mockResolvedValue({ data: {} });
    await journeyApi.end('j1', { status: 'ARRIVED' });
    expect(stopSafetyPhotoCapture).toHaveBeenCalled();
    (stopSafetyPhotoCapture as jest.Mock).mockClear();
    await journeyApi.end('j1', { status: 'SOS' });
    expect(stopSafetyPhotoCapture).not.toHaveBeenCalled();
  });
});
