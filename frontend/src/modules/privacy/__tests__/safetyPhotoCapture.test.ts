jest.mock('../../../services/photoEvidenceService', () => ({
  captureEvidencePhoto: jest.fn(),
  hasEvidenceCameraPermission: jest.fn(),
  releaseEvidenceCamera: jest.fn(),
}));
jest.mock('../privacyApi', () => ({ privacyApi: { revoke: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../../../services/sosOrchestratorService', () => ({ getActiveIncidentId: jest.fn() }));

import { captureEvidencePhoto, hasEvidenceCameraPermission } from '../../../services/photoEvidenceService';
import { getActiveIncidentId } from '../../../services/sosOrchestratorService';
import { privacyApi } from '../privacyApi';
import {
  startSafetyPhotoCapture,
  stopSafetyPhotoCapture,
  stopAndRevoke,
  getCaptureState,
  CAPTURE_INTERVAL_MS,
  MAX_PHOTOS,
  MAX_CAPTURE_MS,
} from '../safetyPhotoCapture';

const capture = captureEvidencePhoto as jest.Mock;
const perm = hasEvidenceCameraPermission as jest.Mock;
const sos = getActiveIncidentId as jest.Mock;

async function advance(ms: number) {
  await jest.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  jest.useFakeTimers();
  capture.mockReset().mockResolvedValue({ uri: 'x' });
  perm.mockReset().mockResolvedValue(true);
  sos.mockReset().mockReturnValue('sos-1');
  (privacyApi.revoke as jest.Mock).mockClear();
});
afterEach(() => {
  stopSafetyPhotoCapture('test');
  jest.useRealTimers();
});

describe('safetyPhotoCapture', () => {
  it('captures immediately then every 20 s', async () => {
    expect(await startSafetyPhotoCapture('inc')).toBe(true);
    expect(capture).toHaveBeenCalledTimes(1);
    await advance(CAPTURE_INTERVAL_MS);
    await advance(CAPTURE_INTERVAL_MS);
    expect(capture).toHaveBeenCalledTimes(3);
    expect(capture).toHaveBeenCalledWith('inc', 'back');
    expect(getCaptureState().photos).toBe(3);
  });

  it('skips silently without camera permission', async () => {
    perm.mockResolvedValue(false);
    expect(await startSafetyPhotoCapture('inc')).toBe(false);
    expect(getCaptureState().active).toBe(false);
    expect(capture).not.toHaveBeenCalled();
  });

  it('stops at the photo cap', async () => {
    await startSafetyPhotoCapture('inc');
    for (let i = 0; i < MAX_PHOTOS + 2; i++) await advance(CAPTURE_INTERVAL_MS);
    expect(getCaptureState().active).toBe(false);
    expect(capture).toHaveBeenCalledTimes(MAX_PHOTOS);
  });

  it('stops at the 15 minute cap', async () => {
    expect(MAX_CAPTURE_MS).toBe(15 * 60_000);
    expect(MAX_PHOTOS).toBe(45);
    await startSafetyPhotoCapture('inc');
    jest.setSystemTime(Date.now() + MAX_CAPTURE_MS);
    await advance(CAPTURE_INTERVAL_MS);
    expect(getCaptureState().active).toBe(false);
  });

  it('stops when the SOS is cancelled', async () => {
    await startSafetyPhotoCapture('inc');
    sos.mockReturnValue(null);
    await advance(CAPTURE_INTERVAL_MS);
    expect(getCaptureState().active).toBe(false);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('gives up quietly after repeated camera failures', async () => {
    capture.mockResolvedValue(null);
    await startSafetyPhotoCapture('inc');
    for (let i = 0; i < 6; i++) await advance(CAPTURE_INTERVAL_MS);
    expect(getCaptureState().active).toBe(false);
  });

  it('Stop button stops capture and revokes access', async () => {
    await startSafetyPhotoCapture('inc');
    await stopAndRevoke();
    expect(getCaptureState().active).toBe(false);
    expect(privacyApi.revoke).toHaveBeenCalledWith('inc');
  });
});
