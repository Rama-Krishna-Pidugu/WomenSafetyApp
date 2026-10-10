import { VoiceDistressGate } from './voiceDistressGate';

describe('VoiceDistressGate (false-positive guard)', () => {
  it('ignores non-matches', () => {
    const g = new VoiceDistressGate();
    expect(g.observe({ detected: false, confidence: 0 }, 0)).toBe('ignore');
  });

  it('fires immediately on a high-confidence match', () => {
    const g = new VoiceDistressGate();
    expect(g.observe({ detected: true, confidence: 0.95 }, 0)).toBe('trigger');
  });

  it('needs a second weak match inside the window', () => {
    const g = new VoiceDistressGate(10_000);
    expect(g.observe({ detected: true, confidence: 0.7 }, 0)).toBe('pending');
    expect(g.observe({ detected: true, confidence: 0.7 }, 5_000)).toBe('trigger');
  });

  it('a weak match outside the window starts over', () => {
    const g = new VoiceDistressGate(10_000);
    expect(g.observe({ detected: true, confidence: 0.7 }, 0)).toBe('pending');
    expect(g.observe({ detected: true, confidence: 0.7 }, 20_000)).toBe('pending');
  });

  it('reset clears a pending observation', () => {
    const g = new VoiceDistressGate();
    g.observe({ detected: true, confidence: 0.7 }, 0);
    g.reset();
    expect(g.observe({ detected: true, confidence: 0.7 }, 1_000)).toBe('pending');
  });
});
