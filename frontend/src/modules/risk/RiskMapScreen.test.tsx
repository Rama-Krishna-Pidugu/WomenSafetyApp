import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react-native';
import { RiskMapScreen } from './RiskMapScreen';
import { riskApi } from './riskApi';

afterEach(cleanup);

jest.mock('react-native-webview', () => {
  const React = require('react');
  const { View } = require('react-native');
  return {
    WebView: React.forwardRef((props: any, ref: any) => {
      React.useImperativeHandle(ref, () => ({
        injectJavaScript: jest.fn(),
      }));
      return <View testID="mock-risk-map-webview" {...props} />;
    }),
  };
});

jest.mock('../location/services/locationService', () => ({
  locationService: {
    getCurrentLocation: jest.fn().mockResolvedValue({
      coordinates: { latitude: 12.9716, longitude: 77.5946 },
      address: { street: '100 Feet Rd', city: 'Indiranagar, Bengaluru' },
    }),
  },
}));

jest.mock('./riskApi', () => ({
  riskApi: {
    predict: jest.fn(),
    zones: jest.fn(),
    getNearbyIncidents: jest.fn(),
    score: jest.fn(),
    simulatedZones: jest.fn(),
  },
}));

const mockRiskApi = riskApi as jest.Mocked<typeof riskApi>;

const SAMPLE_PREDICTION = {
  lat: 12.9716,
  lng: 77.5946,
  score: 38.5,
  category: 'Moderate Risk' as const,
  level: 'MEDIUM' as const,
  confidence: 72,
  insufficient_data: false,
  summary: 'Moderate risk due to evening hours and 2 nearby community reports.',
  reasons: ['2 community safety reports in vicinity', 'Nighttime visibility multiplier active'],
  factors: {
    historical_crime: { available: true, raw_weight: 4.5, normalized_score: 22.0 },
    verified_reports: { available: true, count: 2, total_weight: 5.0, top_types: ['HARASSMENT'] },
    time_of_day: { available: true, period: 'Night', multiplier: 1.35, local_hour: 21 },
    population_density: { available: false, level: 'MODERATE', density_sqkm: null },
    street_lighting: { available: true, status: 'POOR', reports_count: 1 },
    weather_conditions: { available: false, status: 'UNAVAILABLE', temp_c: null },
  },
  signals: { incidents: 2, reports: 3, behavior: 0 },
  data_freshness: 'Fresh (updated 5m ago)',
};

const SAMPLE_ZONES = {
  cells: [
    {
      id: 'cell-1',
      lat: 12.9716,
      lng: 77.5946,
      bounds: [
        [12.97, 77.59],
        [12.973, 77.593],
      ] as [[number, number], [number, number]],
      score: 38.5,
      level: 'MEDIUM' as const,
      reasons: ['2 reports nearby'],
      signals: { incidents: 2, reports: 2, behavior: 0 },
    },
  ],
  radius_km: 3.0,
  generated_at: '2026-10-12T19:00:00Z',
};

const SAMPLE_INCIDENTS = [
  {
    id: 'inc-101',
    kind: 'REPORT',
    report_type: 'STREET_LIGHTING_DARK',
    title: 'Poor street lighting on 12th Main',
    description: 'Multiple streetlights off between 8pm and 11pm.',
    status: 'VERIFIED',
    approx_lat: 12.972,
    approx_lng: 77.595,
    distance_km: 0.25,
    created_at: '2026-10-12T18:30:00Z',
  },
];

const SAMPLE_SIMULATED_ZONES = {
  zones: [
    {
      id: 'sim-bengaluru-east',
      region_name: 'Bengaluru East',
      is_simulated: true,
      source: 'Women Safety Project (Simulated Benchmark)',
      boundary_type: 'APPROXIMATE_BOUNDING_BOX',
      is_approximate_boundary: true,
      disclaimer: 'SIMULATION DATA — NOT VERIFIED CRIME STATISTICS',
      boundary_limitation_note:
        'Approximate regional representation for demonstration only; not official municipal boundaries.',
      center_lat: 12.9716,
      center_lng: 77.6412,
      bounds: { south: 12.9316, west: 77.6012, north: 13.0116, east: 77.6812 },
      total_incidents: 476,
      avg_severity: 3.47,
      dominant_crime_type: 'Harassment',
      risk_score: 48.6,
      risk_level: 'MEDIUM' as const,
      reasons: [
        'SIMULATION DATA — NOT VERIFIED CRIME STATISTICS',
        '476 synthetic benchmark records (Women Safety Project)',
      ],
    },
  ],
  count: 1,
  is_simulated: true,
  disclaimer: 'SIMULATION DATA — NOT VERIFIED CRIME STATISTICS',
  boundary_source_limitation:
    'Official municipal polygon boundaries are not provided in the source synthetic dataset; geographic bounding box is an approximate representation for simulation/benchmarking demonstration only.',
};

describe('Module 11: RiskMapScreen Component', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRiskApi.predict.mockResolvedValue(SAMPLE_PREDICTION as any);
    mockRiskApi.zones.mockResolvedValue(SAMPLE_ZONES as any);
    mockRiskApi.getNearbyIncidents.mockResolvedValue(SAMPLE_INCIDENTS as any);
    mockRiskApi.simulatedZones.mockResolvedValue(SAMPLE_SIMULATED_ZONES as any);
  });

  it('renders the screen title, location bar, and time filters', async () => {
    await render(<RiskMapScreen />);

    expect(screen.getByText('Risk Zone Prediction')).toBeTruthy();
    expect(screen.getByText('GPS Active')).toBeTruthy();

    await waitFor(() => {
      expect(screen.getByText(/100 Feet Rd/)).toBeTruthy();
    });

    expect(screen.getByText(/Now/)).toBeTruthy();
    expect(screen.getByText(/\+3 hours/)).toBeTruthy();
    expect(screen.getByText(/Tonight/)).toBeTruthy();
  });

  it('renders all four risk categories in the legend', async () => {
    await render(<RiskMapScreen />);

    await waitFor(() => {
      expect(screen.getByText('Risk Classification Legend')).toBeTruthy();
    });

    expect(screen.getByText('Safe Zone')).toBeTruthy();
    expect(screen.getAllByText('Moderate Risk').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('High Risk')).toBeTruthy();
    expect(screen.getByText('Crime Hotspot')).toBeTruthy();

    expect(screen.getByText('Score 0 – 24')).toBeTruthy();
    expect(screen.getByText('Score 25 – 49')).toBeTruthy();
    expect(screen.getByText('Score 50 – 74')).toBeTruthy();
    expect(screen.getByText('Score 75 – 100')).toBeTruthy();
  });

  it('renders the risk summary card with score, confidence, and freshness', async () => {
    await render(<RiskMapScreen />);

    await waitFor(() => {
      expect(screen.getByText('39')).toBeTruthy(); // 38.5 rounded
    });

    expect(screen.getByText('AI Risk Assessment')).toBeTruthy();
    expect(screen.getAllByText('Moderate Risk').length).toBeGreaterThan(0);
    expect(screen.getByText(/Confidence:/)).toBeTruthy();
    expect(screen.getByText(/Fresh \(updated 5m ago\)/)).toBeTruthy();
  });

  it('renders contributing factors breakdown', async () => {
    await render(<RiskMapScreen />);

    await waitFor(() => {
      expect(screen.getByText('Contributing Factors')).toBeTruthy();
    });

    expect(screen.getByText('Time of Day & Week')).toBeTruthy();
    expect(screen.getByText('Historical Incidents')).toBeTruthy();
    expect(screen.getByText('Community Safety Reports')).toBeTruthy();
    expect(screen.getByText('Street Lighting')).toBeTruthy();
  });

  it('renders nearby incidents section with anonymized reports', async () => {
    await render(<RiskMapScreen />);

    await waitFor(() => {
      expect(screen.getByText('Nearby Verified Incidents (1)')).toBeTruthy();
    });

    expect(screen.getByText('Poor street lighting on 12th Main')).toBeTruthy();
    expect(screen.getByText(/0.25 km away/)).toBeTruthy();
  });

  it('renders responsible safety disclaimer', async () => {
    await render(<RiskMapScreen />);

    await waitFor(() => {
      expect(screen.getByText(/Risk predictions are statistical estimates/)).toBeTruthy();
    });
  });

  it('handles back button press', async () => {
    const onBack = jest.fn();
    await render(<RiskMapScreen onBack={onBack} />);

    const backButton = screen.getByLabelText('Back');
    fireEvent.press(backButton);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('handles refresh button press', async () => {
    await render(<RiskMapScreen />);

    await waitFor(() => {
      expect(mockRiskApi.predict).toHaveBeenCalledTimes(1);
    });

    const refreshButton = screen.getByLabelText('Refresh Risk Prediction');
    fireEvent.press(refreshButton);

    await waitFor(() => {
      expect(mockRiskApi.predict).toHaveBeenCalledTimes(2);
    });
  });

  it('renders persistent disclaimer banner for simulation benchmark layer', async () => {
    await render(<RiskMapScreen />);

    await waitFor(() => {
      expect(screen.getByTestId('simulation-disclaimer-banner')).toBeTruthy();
      expect(screen.getByText('SIMULATION DATA — NOT VERIFIED CRIME STATISTICS')).toBeTruthy();
    });
  });

  it('toggles simulation overlay on and off via toggle chip', async () => {
    await render(<RiskMapScreen />);

    await waitFor(() => {
      expect(screen.getByTestId('toggle-simulation-overlay')).toBeTruthy();
    });

    const toggleChip = screen.getByTestId('toggle-simulation-overlay');
    expect(screen.getByText('🧪 Simulation Active')).toBeTruthy();

    fireEvent.press(toggleChip);

    await waitFor(() => {
      expect(screen.getByText('🧪 Simulation Off')).toBeTruthy();
      expect(screen.queryByTestId('simulation-disclaimer-banner')).toBeNull();
    });
  });

  it('maintains data isolation without mixing simulated records into real prediction score', async () => {
    await render(<RiskMapScreen />);

    await waitFor(() => {
      expect(screen.getByText('39')).toBeTruthy();
      expect(screen.getByText('Nearby Verified Incidents (1)')).toBeTruthy();
    });

    // Real score remains 38.5 (rounded 39), NOT overwritten by simulated zone's score 48.6
    expect(mockRiskApi.predict).toHaveBeenCalledWith(12.9716, 77.5946, 2, expect.any(Date));
  });
});
