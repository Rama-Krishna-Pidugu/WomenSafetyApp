const mockTriggerSOS = jest.fn().mockResolvedValue('inc-1');
jest.mock('../../services/sosOrchestratorService', () => ({ triggerSOS: (...a: unknown[]) => mockTriggerSOS(...a) }));

import {
  __resetSosCountdownStore,
  cancelSosCountdown,
  fireSosCountdown,
  getSosCountdownState,
  registerSosFireHandler,
  requestSosCountdown,
} from './sosCountdownStore';

beforeEach(() => {
  __resetSosCountdownStore();
  mockTriggerSOS.mockClear();
});

describe('sosCountdownStore', () => {
  it('only one countdown at a time', () => {
    expect(requestSosCountdown({ source: 'VOICE' })).toBe(true);
    expect(requestSosCountdown({ source: 'JOURNEY' })).toBe(false);
  });

  it('cancel hides the overlay, runs onCancel and never triggers SOS', async () => {
    const onCancel = jest.fn();
    const onFire = jest.fn();
    requestSosCountdown({ source: 'VOICE', onCancel, onFire });
    cancelSosCountdown();
    expect(getSosCountdownState().visible).toBe(false);
    expect(onCancel).toHaveBeenCalled();
    await fireSosCountdown();
    expect(onFire).not.toHaveBeenCalled();
    expect(mockTriggerSOS).not.toHaveBeenCalled();
  });

  it('fire hands the source to the registered host handler', async () => {
    const handler = jest.fn().mockReturnValue(true);
    registerSosFireHandler(handler);
    const onFire = jest.fn();
    requestSosCountdown({ source: 'VOICE', onFire });
    await fireSosCountdown();
    expect(onFire).toHaveBeenCalled();
    expect(handler).toHaveBeenCalledWith('VOICE');
    expect(mockTriggerSOS).not.toHaveBeenCalled();
  });

  it('calls triggerSOS directly when no host is mounted', async () => {
    requestSosCountdown({ source: 'VOICE' });
    await fireSosCountdown();
    expect(mockTriggerSOS).toHaveBeenCalledWith('VOICE');
  });

  it('falls back to triggerSOS when the host could not open the SOS screen', async () => {
    registerSosFireHandler(() => false);
    requestSosCountdown({ source: 'JOURNEY' });
    await fireSosCountdown();
    expect(mockTriggerSOS).toHaveBeenCalledWith('JOURNEY');
  });
});
