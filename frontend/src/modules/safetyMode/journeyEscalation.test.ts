import { EscalationMachine } from './journeyEscalation';
import { VoiceDistressGate } from './voiceDistressGate';
import { Signal } from './journeyMonitor';

const T = 1_000_000;
const sig = (type: Signal['type'], at = T): Signal => ({ type, ts: at });

describe('EscalationMachine', () => {
  it('stage 1: a strong signal opens the Are-you-OK prompt', () => {
    const m = new EscalationMachine();
    const fx = m.onSignal(sig('OFF_ROUTE'), T);
    expect(fx).toEqual([expect.objectContaining({ type: 'SHOW_PROMPT', stage: 1, timeoutS: 45 })]);
    expect(m.stage).toBe(1);
  });

  it('a single weak signal does not prompt; two distinct weak signals do', () => {
    const m = new EscalationMachine();
    expect(m.onSignal(sig('RUNNING'), T)).toEqual([]);
    expect(m.onSignal(sig('RUNNING', T + 1000), T + 1000)).toEqual([]);
    expect(m.onSignal(sig('SUDDEN_STOP', T + 2000), T + 2000)[0]).toMatchObject({ type: 'SHOW_PROMPT' });
  });

  it('"I am fine" resets and suppresses re-prompting for the cooldown', () => {
    const m = new EscalationMachine();
    m.onSignal(sig('OFF_ROUTE'), T);
    const fx = m.respond('FINE', T + 5000);
    expect(fx.map((f) => f.type)).toEqual(['RESPONSE_LOGGED', 'HIDE_PROMPT']);
    expect(m.stage).toBe(0);
    expect(m.onSignal(sig('OFF_ROUTE', T + 20_000), T + 20_000)).toEqual([]);
    expect(m.onSignal(sig('OFF_ROUTE', T + 400_000), T + 400_000)[0]).toMatchObject({ type: 'SHOW_PROMPT' });
  });

  it('snooze emits a 10 minute SNOOZE effect', () => {
    const m = new EscalationMachine();
    m.onSignal(sig('STATIONARY'), T);
    const fx = m.respond('SNOOZE', T + 1000);
    expect(fx).toContainEqual({ type: 'SNOOZE', ms: 10 * 60_000 });
    expect(m.onSignal(sig('OFF_ROUTE', T + 60_000), T + 60_000)).toEqual([]);
  });

  it('unanswered prompt -> stage 2 (escalate + second prompt) -> stage 3 SOS countdown', () => {
    const m = new EscalationMachine();
    m.onSignal(sig('OFF_ROUTE'), T);
    expect(m.tick(T + 44_000)).toEqual([]);
    const s2 = m.tick(T + 46_000);
    expect(s2.map((f) => f.type)).toEqual(['HIDE_PROMPT', 'ESCALATE_STAGE2', 'SHOW_PROMPT']);
    expect(m.stage).toBe(2);
    const s3 = m.tick(T + 46_000 + 46_000);
    expect(s3.map((f) => f.type)).toEqual(['HIDE_PROMPT', 'HIDE_PROMPT', 'START_SOS_COUNTDOWN']);
    expect(s3[s3.length - 1]).toMatchObject({ countdownS: 5 });
    expect(m.stage).toBe(3);
  });

  it('two distinct strong signals while stage 1 is open escalates to stage 2', () => {
    const m = new EscalationMachine();
    m.onSignal(sig('OFF_ROUTE'), T);
    const fx = m.onSignal(sig('MOVING_AWAY', T + 10_000), T + 10_000);
    expect(fx.map((f) => f.type)).toEqual(['ESCALATE_STAGE2', 'SHOW_PROMPT']);
    expect(m.stage).toBe(2);
  });

  it('Help, impact and voice distress go straight to the SOS countdown', () => {
    const a = new EscalationMachine();
    a.onSignal(sig('OFF_ROUTE'), T);
    expect(a.respond('HELP', T + 1000).map((f) => f.type)).toContain('START_SOS_COUNTDOWN');
    const b = new EscalationMachine();
    expect(b.onSignal(sig('IMPACT'), T).map((f) => f.type)).toContain('START_SOS_COUNTDOWN');
    const c = new EscalationMachine();
    expect(c.onSignal(sig('VOICE_DISTRESS'), T).map((f) => f.type)).toContain('START_SOS_COUNTDOWN');
  });

  it('ARRIVED / REROUTE_NEEDED never escalate', () => {
    const m = new EscalationMachine();
    expect(m.onSignal(sig('ARRIVED'), T)).toEqual([]);
    expect(m.onSignal(sig('REROUTE_NEEDED'), T)).toEqual([]);
  });

  it('respects overridden prompt timeout', () => {
    const m = new EscalationMachine({ prompt_timeout_s: 10 });
    m.onSignal(sig('OFF_ROUTE'), T);
    expect(m.tick(T + 11_000).map((f) => f.type)).toContain('ESCALATE_STAGE2');
  });
});

describe('VoiceDistressGate', () => {
  it('fires immediately on high confidence', () => {
    const g = new VoiceDistressGate();
    expect(g.observe({ detected: true, confidence: 1 }, T)).toBe('trigger');
    expect(g.observe({ detected: true, confidence: 0.95 }, T)).toBe('trigger');
  });

  it('needs a second weak match within 10 s', () => {
    const g = new VoiceDistressGate();
    expect(g.observe({ detected: true, confidence: 0.7 }, T)).toBe('pending');
    expect(g.observe({ detected: true, confidence: 0.7 }, T + 5000)).toBe('trigger');
  });

  it('a second weak match after the window only re-arms', () => {
    const g = new VoiceDistressGate();
    expect(g.observe({ detected: true, confidence: 0.7 }, T)).toBe('pending');
    expect(g.observe({ detected: true, confidence: 0.7 }, T + 11_000)).toBe('pending');
  });

  it('ignores non matches', () => {
    expect(new VoiceDistressGate().observe({ detected: false, confidence: 0 }, T)).toBe('ignore');
  });
});
