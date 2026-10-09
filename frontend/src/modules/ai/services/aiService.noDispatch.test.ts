const mockTrigger = jest.fn();
jest.mock('../../emergency/services/emergencyService', () => ({
  emergencyService: { triggerEmergency: (...a: unknown[]) => mockTrigger(...a) },
}));

import { aiService } from './aiService';

describe('AIService: chat is informational only', () => {
  const userId = 'no-dispatch-user';

  beforeEach(async () => {
    mockTrigger.mockClear();
    await aiService.clearHistory(userId);
  });

  it('a distress message never triggers emergency dispatch or contact notification', async () => {
    const result = await aiService.processUserQuery(userId, 'help me, I am in danger');
    expect(result.distressDetected).toBe(true);
    expect(mockTrigger).not.toHaveBeenCalled();
    expect(result.assistantMessage.content).toContain('Nothing has been sent to your contacts');
    expect(result.assistantMessage.actionPayload?.suggestedActions).toContain('Call 112');
  });

  it('the keyword path does not claim that an alert was sent', async () => {
    const r = await aiService.processEmergencyKeyword(userId, 'help', 'help');
    expect(mockTrigger).not.toHaveBeenCalled();
    expect(r.assistantMessage.content).toContain('Nothing has been sent automatically');
  });

  it('ordinary questions are not flagged', async () => {
    const result = await aiService.processUserQuery(userId, 'what are my legal rights');
    expect(result.distressDetected).toBe(false);
  });
});
