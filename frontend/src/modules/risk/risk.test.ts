jest.mock('../../api/apiClient', () => ({
  apiClient: {
    get: jest.fn(),
    post: jest.fn(),
  },
}));

import { apiClient } from '../../api/apiClient';
import {
  scoreToCategory,
  scoreToColor,
  scoreToLevel,
  RISK_THRESHOLDS,
  RISK_COLORS,
} from './RiskBadge';
import { riskApi } from './riskApi';
import { whenToDate } from './RiskMapScreen';

const mockGet = apiClient.get as jest.Mock;
const mockPost = apiClient.post as jest.Mock;

describe('Module 11: Risk Category and Thresholds', () => {
  it('correctly maps 0-24.9 to Safe Zone', () => {
    expect(scoreToCategory(0)).toBe('Safe Zone');
    expect(scoreToCategory(12)).toBe('Safe Zone');
    expect(scoreToCategory(24.9)).toBe('Safe Zone');
    expect(scoreToColor(0)).toBe(RISK_COLORS['Safe Zone']);
    expect(scoreToLevel(0)).toBe('LOW');
  });

  it('correctly maps 25.0-49.9 to Moderate Risk', () => {
    expect(scoreToCategory(25.0)).toBe('Moderate Risk');
    expect(scoreToCategory(37.5)).toBe('Moderate Risk');
    expect(scoreToCategory(49.9)).toBe('Moderate Risk');
    expect(scoreToColor(30)).toBe(RISK_COLORS['Moderate Risk']);
    expect(scoreToLevel(30)).toBe('MEDIUM');
  });

  it('correctly maps 50.0-74.9 to High Risk', () => {
    expect(scoreToCategory(50.0)).toBe('High Risk');
    expect(scoreToCategory(62)).toBe('High Risk');
    expect(scoreToCategory(74.9)).toBe('High Risk');
    expect(scoreToColor(60)).toBe(RISK_COLORS['High Risk']);
    expect(scoreToLevel(60)).toBe('HIGH');
  });

  it('correctly maps 75.0-100 to Crime Hotspot', () => {
    expect(scoreToCategory(75.0)).toBe('Crime Hotspot');
    expect(scoreToCategory(88)).toBe('Crime Hotspot');
    expect(scoreToCategory(100)).toBe('Crime Hotspot');
    expect(scoreToColor(90)).toBe(RISK_COLORS['Crime Hotspot']);
    expect(scoreToLevel(90)).toBe('CRITICAL');
  });

  it('handles negative or out of bounds scores safely', () => {
    expect(scoreToCategory(-5)).toBe('Safe Zone');
    expect(scoreToCategory(105)).toBe('Crime Hotspot');
  });

  it('contains exactly 4 mutually exclusive categories in RISK_THRESHOLDS', () => {
    expect(RISK_THRESHOLDS).toHaveLength(4);
    const names = RISK_THRESHOLDS.map((t) => t.category);
    expect(names).toEqual(['Safe Zone', 'Moderate Risk', 'High Risk', 'Crime Hotspot']);
  });
});

describe('Module 11: whenToDate helper', () => {
  it('returns reference date for now', () => {
    const fixed = new Date('2026-10-12T14:00:00Z');
    const res = whenToDate('now', fixed);
    expect(res.getTime()).toBe(fixed.getTime());
  });

  it('advances 3 hours for plus3', () => {
    const fixed = new Date('2026-10-12T14:00:00Z');
    const res = whenToDate('plus3', fixed);
    expect(res.getTime() - fixed.getTime()).toBe(3 * 3600 * 1000);
  });

  it('sets tonight hour to 22', () => {
    const fixed = new Date('2026-10-12T10:00:00');
    const res = whenToDate('tonight', fixed);
    expect(res.getHours()).toBe(22);
  });
});

describe('Module 11: riskApi Client', () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockPost.mockReset();
  });

  it('calls POST /api/v1/risk/predict with normalized payload', async () => {
    const mockPrediction = {
      score: 35.5,
      category: 'Moderate Risk',
      level: 'MEDIUM',
      confidence: 65,
      confidence_label: 'Moderate',
      factors: {
        time_of_day: { period: 'Night', multiplier: 1.3 },
      },
      explanation: 'Moderate risk due to evening hours.',
      last_updated: '2026-10-12T19:00:00Z',
    };
    mockPost.mockResolvedValueOnce({ data: mockPrediction });

    const evalDate = new Date('2026-10-12T20:00:00Z');
    const res = await riskApi.predict(12.9716, 77.5946, 2.0, evalDate);

    expect(mockPost).toHaveBeenCalledWith('/api/v1/risk/predict', expect.objectContaining({
      lat: 12.9716,
      lng: 77.5946,
      radius_km: 2.0,
    }));
    expect(res.category).toBe('Moderate Risk');
    expect(res.score).toBe(35.5);
  });

  it('calls GET /api/v1/risk/nearby-incidents with query params', async () => {
    const mockIncidents = {
      incidents: [
        {
          id: 'inc-1',
          type: 'HARASSMENT',
          severity: 3,
          time_ago: '2 hours ago',
          distance_meters: 150,
          verified: true,
        },
      ],
      count: 1,
      radius_km: 2.5,
    };
    mockGet.mockResolvedValueOnce({ data: mockIncidents });

    const items = await riskApi.getNearbyIncidents(12.97, 77.59, 2.5, 10);
    expect(mockGet).toHaveBeenCalledWith('/api/v1/risk/nearby-incidents', {
      params: { lat: 12.97, lng: 77.59, radius_km: 2.5, limit: 10 },
    });
    expect(items).toHaveLength(1);
    expect((items[0] as any).verified).toBe(true);
  });

  it('calls GET /api/v1/risk/zones with proper params', async () => {
    const mockZones = {
      cells: [
        { id: 'cell-1', lat: 12.97, lng: 77.59, bounds: [[0, 0], [1, 1]], score: 20, level: 'LOW' },
      ],
      radius_km: 3.0,
      generated_at: '2026-10-12T19:00:00Z',
    };
    mockGet.mockResolvedValueOnce({ data: mockZones });

    const res = await riskApi.zones(12.97, 77.59, 3.0);
    expect(mockGet).toHaveBeenCalledWith('/api/v1/risk/zones', {
      params: { lat: 12.97, lng: 77.59, radius_km: 3.0, at: undefined },
    });
    expect(res.cells).toHaveLength(1);
  });

  it('calls GET /api/v1/risk/simulated-zones and parses synthetic benchmark response', async () => {
    const mockSim = {
      zones: [
        {
          id: 'sim-bengaluru-east',
          region_name: 'Bengaluru East',
          is_simulated: true,
          source: 'Women Safety Project (Simulated Benchmark)',
          boundary_type: 'APPROXIMATE_BOUNDING_BOX',
          is_approximate_boundary: true,
          disclaimer: 'SIMULATION DATA — NOT VERIFIED CRIME STATISTICS',
          boundary_limitation_note: 'Approximate demonstration bounds',
          center_lat: 12.9716,
          center_lng: 77.6412,
          bounds: { south: 12.93, west: 77.60, north: 13.01, east: 77.68 },
          total_incidents: 476,
          avg_severity: 3.47,
          dominant_crime_type: 'Harassment',
          risk_score: 48.6,
          risk_level: 'MEDIUM',
        },
      ],
      count: 1,
      is_simulated: true,
      disclaimer: 'SIMULATION DATA — NOT VERIFIED CRIME STATISTICS',
      boundary_source_limitation: 'Official municipal polygon boundaries not in source dataset',
    };
    mockGet.mockResolvedValueOnce({ data: mockSim });

    const res = await riskApi.simulatedZones(12.9716, 77.6412, 50.0);
    expect(mockGet).toHaveBeenCalledWith('/api/v1/risk/simulated-zones', {
      params: { lat: 12.9716, lng: 77.6412, radius_km: 50.0 },
    });
    expect(res.is_simulated).toBe(true);
    expect(res.disclaimer).toBe('SIMULATION DATA — NOT VERIFIED CRIME STATISTICS');
    expect(res.zones).toHaveLength(1);
    expect(res.zones[0].is_simulated).toBe(true);
    expect(res.zones[0].is_approximate_boundary).toBe(true);
  });
});
