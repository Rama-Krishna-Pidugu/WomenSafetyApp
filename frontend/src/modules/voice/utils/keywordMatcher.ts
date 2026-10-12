/**
 * Pure, Unit-Testable Text Normalizer & Emergency Keyword Matching Engine
 * Supports Multi-language phrase dictionaries for English, Telugu, and Hindi.
 */

import { SupportedLanguage } from '../types/voiceRecognition.types';

export interface KeywordDetectionResult {
  detected: boolean;
  keyword: string | null;
  confidence: number; // 0.0 to 1.0
  language: string;
}

export type EmergencyKeywordDictionary = Record<SupportedLanguage, string[]>;

/**
 * Multi-Language Emergency Keyword Dictionary
 */
export const DEFAULT_KEYWORD_DICTIONARY: EmergencyKeywordDictionary = {
  'en-US': [
    'Help',
    'Help me',
    'Save me',
    'Emergency',
    'Call Police',
    'I am in danger',
    'Someone is following me',
    'Danger',
  ],
  'te-IN': [
    'సహాయం',
    'నన్ను కాపాడండి',
    'కాపాడండి',
    'ప్రమాదం',
    'పోలీసులకు కాల్ చేయండి',
    'sahayam',
    'kapadandi',
    'nannu kapadandi',
    'pramadam',
    'police ki call cheyandi',
    'help',
    'emergency',
    'save me',
  ],
  'hi-IN': [
    'बचाओ',
    'मदद',
    'मदद करो',
    'पुलिस को बुलाओ',
    'मैं खतरे में हूँ',
    'खतरा',
    'bachao',
    'madad',
    'madad karo',
    'police ko bulao',
    'khatra',
    'danger',
    'help',
    'emergency',
    'save me',
  ],
  'ta-IN': [
    'காப்பாத்துங்க',
    'உதவி',
    'உதவி செய்யுங்கள்',
    'அவசரம்',
    'ஆபத்து',
    'kaappathunga',
    'udhavi',
    'udhavi seiyungal',
    'avasaram',
    'aabathu',
    'help',
    'emergency',
    'save me',
  ],
  'es-ES': [
    'Emergencia',
    'Ayuda',
    'Ayúdame',
    'Socorro',
    'Peligro',
    'Llama a la policía',
    'llama a la policia',
    'help',
    'emergency',
    'save me',
  ],
};

/**
 * Unit-Testable Helper: Normalize text by converting to lowercase, removing punctuation,
 * and collapsing repeated spaces.
 */
export const normalizeText = (text: string): string => {
  if (!text) return '';
  return text
    .toLowerCase()
    .replace(/[.,\/#!$%\^&\*;:{}=\-_`~()?'"“„”’‘…|<>+\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
};

/**
 * Matches at or above this score are "high confidence" (exact phrase or whole-word
 * containment) and may trigger on their own. Lower scores are fuzzy/partial matches that
 * callers must confirm a second time.
 */
export const HIGH_CONFIDENCE_MATCH = 0.9;

const containsWholePhrase = (input: string, target: string): boolean =>
  ` ${input} `.includes(` ${target} `);

/**
 * Unit-Testable Helper: Calculate match confidence score (0.0 to 1.0)
 *  - 1.0  exact phrase
 *  - 0.95 phrase appears in the input as whole words ("please help me now")
 *  - <0.9 anything weaker (sub-word substrings, fragments, scrambled word overlap)
 */
export const calculateMatchScore = (normalizedInput: string, normalizedTarget: string): number => {
  if (!normalizedInput || !normalizedTarget) return 0.0;

  if (normalizedInput === normalizedTarget) return 1.0;

  if (containsWholePhrase(normalizedInput, normalizedTarget)) return 0.95;

  // Input is a whole-word fragment of the target phrase, e.g. "save" for "save me".
  if (containsWholePhrase(normalizedTarget, normalizedInput) && normalizedInput.length >= 3) return 0.85;

  // Sub-word substring match ("helpful" contains "help"): weak, needs confirmation.
  if (normalizedInput.includes(normalizedTarget)) return 0.7;

  // Word token overlap matching (never reaches HIGH_CONFIDENCE_MATCH)
  const inputWords = new Set(normalizedInput.split(' '));
  const targetWords = normalizedTarget.split(' ');
  const matchedCount = targetWords.filter(w => inputWords.has(w)).length;

  if (targetWords.length > 0 && matchedCount > 0) {
    const ratio = matchedCount / targetWords.length;
    return Math.min(0.85, ratio * 0.85);
  }

  return 0.0;
};

/**
 * Evaluate raw transcript text against emergency phrase dictionary for a target locale
 */
export const evaluateKeywordMatch = (
  rawTranscript: string,
  language: SupportedLanguage = 'en-US',
  dictionary: EmergencyKeywordDictionary = DEFAULT_KEYWORD_DICTIONARY,
  confidenceThreshold: number = 0.6
): KeywordDetectionResult => {
  const normalizedInput = normalizeText(rawTranscript);

  if (!normalizedInput) {
    return {
      detected: false,
      keyword: null,
      confidence: 0.0,
      language,
    };
  }

  const targetKeywords = dictionary[language] || dictionary['en-US'] || [];
  let bestMatchKeyword: string | null = null;
  let highestConfidence = 0.0;
  let matchedLanguage: SupportedLanguage = language;

  for (const keyword of targetKeywords) {
    const normalizedKeyword = normalizeText(keyword);
    const score = calculateMatchScore(normalizedInput, normalizedKeyword);

    if (score > highestConfidence) {
      highestConfidence = score;
      bestMatchKeyword = keyword;
    }
  }

  // Cross-language fallback check (e.g. user speaks "bachao" or "help" when locale is te-IN or en-US)
  if (highestConfidence < 0.9) {
    for (const [langKey, keywords] of Object.entries(dictionary) as [SupportedLanguage, string[]][]) {
      if (langKey === language) continue;
      for (const keyword of keywords) {
        const normalizedKeyword = normalizeText(keyword);
        const score = calculateMatchScore(normalizedInput, normalizedKeyword);
        if (score > highestConfidence) {
          highestConfidence = score;
          bestMatchKeyword = keyword;
          matchedLanguage = langKey;
        }
      }
    }
  }

  const isDetected = highestConfidence >= confidenceThreshold;

  return {
    detected: isDetected,
    keyword: isDetected ? bestMatchKeyword : null,
    confidence: highestConfidence,
    language: matchedLanguage,
  };
};
