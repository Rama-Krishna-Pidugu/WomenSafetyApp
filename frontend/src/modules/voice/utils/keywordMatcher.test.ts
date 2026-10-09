import {
  calculateMatchScore,
  evaluateKeywordMatch,
  normalizeText,
  HIGH_CONFIDENCE_MATCH,
} from './keywordMatcher';

describe('keywordMatcher', () => {
  it('exact phrase scores 1.0', () => {
    expect(calculateMatchScore('help me', 'help me')).toBe(1);
    expect(evaluateKeywordMatch('Help me!', 'en-US').confidence).toBe(1);
  });

  it('whole-word containment stays high confidence', () => {
    const r = evaluateKeywordMatch('please help me now', 'en-US');
    expect(r.detected).toBe(true);
    expect(r.confidence).toBeGreaterThanOrEqual(HIGH_CONFIDENCE_MATCH);
    expect(['Help', 'Help me']).toContain(r.keyword);
  });

  it('sub-word substrings are weak (< 0.9) so they need confirmation', () => {
    expect(calculateMatchScore('helpful', 'help')).toBeLessThan(HIGH_CONFIDENCE_MATCH);
    expect(calculateMatchScore('the helpline is busy', 'help')).toBeLessThan(HIGH_CONFIDENCE_MATCH);
    const r = evaluateKeywordMatch('thanks for being helpful', 'en-US');
    expect(r.confidence).toBeLessThan(HIGH_CONFIDENCE_MATCH);
  });

  it('partial or scrambled phrases never reach the high-confidence tier', () => {
    expect(calculateMatchScore('me help', 'help me')).toBeLessThan(HIGH_CONFIDENCE_MATCH);
    expect(calculateMatchScore('save', 'save me')).toBeLessThan(HIGH_CONFIDENCE_MATCH);
    expect(calculateMatchScore('following', 'someone is following me')).toBeLessThan(HIGH_CONFIDENCE_MATCH);
  });

  it('works for Hindi and Telugu phrases', () => {
    expect(evaluateKeywordMatch('बचाओ', 'hi-IN').confidence).toBe(1);
    expect(evaluateKeywordMatch('सहायता चाहिए मदद', 'hi-IN').confidence).toBeGreaterThanOrEqual(HIGH_CONFIDENCE_MATCH);
    expect(evaluateKeywordMatch('సహాయం', 'te-IN').confidence).toBe(1);
  });

  it('normalizes punctuation and case', () => {
    expect(normalizeText('  HELP!!  Me? ')).toBe('help me');
  });
});
