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
import { detectChatDistress, logChatDistress, CHAT_DISTRESS_LOG_KEY } from './chatDistress';
import {
  requestSosCountdown,
  getSosCountdownState,
  cancelSosCountdown,
  fireSosCountdown,
  registerSosFireHandler,
  __resetSosCountdownStore,
} from './sosCountdownStore';

describe('chatDistress', () => {
  it('flags distress phrases and ignores normal chat', () => {
    expect(detectChatDistress('I need emergency help right now')).toBe(true);
    expect(detectChatDistress('help me please')).toBe(true);
    expect(detectChatDistress('someone is following me')).toBe(true);
    expect(detectChatDistress('what are my legal rights')).toBe(false);
    expect(detectChatDistress('')).toBe(false);
  });

  it('logs locally only: timestamp, no message, no network', async () => {
    await logChatDistress(new Date('2026-01-01T00:00:00Z'));
    const list = JSON.parse(mockStore[CHAT_DISTRESS_LOG_KEY]);
    expect(list).toEqual([{ type: 'CHAT_DISTRESS_DETECTED', at: '2026-01-01T00:00:00.000Z' }]);
    expect(apiClient.post).not.toHaveBeenCalled();
  });
});

describe('sosCountdownStore', () => {
  beforeEach(() => __resetSosCountdownStore());

  it('shows once, cancel hides and calls onCancel', () => {
    const onCancel = jest.fn();
    expect(requestSosCountdown({ source: 'VOICE', onCancel })).toBe(true);
    expect(requestSosCountdown({ source: 'VOICE' })).toBe(false);
    expect(getSosCountdownState()).toMatchObject({ visible: true, source: 'VOICE', durationSecs: 5 });
    cancelSosCountdown();
    expect(getSosCountdownState().visible).toBe(false);
    expect(onCancel).toHaveBeenCalled();
  });

  it('fire routes to the registered handler with the source', async () => {
    const h = jest.fn();
    registerSosFireHandler(h);
    requestSosCountdown({ source: 'JOURNEY' });
    await fireSosCountdown();
    expect(h).toHaveBeenCalledWith('JOURNEY');
    expect(getSosCountdownState().visible).toBe(false);
  });
});
