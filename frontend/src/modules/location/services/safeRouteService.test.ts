import { safeRouteService } from './safeRouteService';
import { nearbyPlacesService } from './nearbyPlacesService';
import { firebaseAuthService } from '../../../infrastructure/auth/firebaseAuthService';

jest.mock('../../../infrastructure/auth/firebaseAuthService', () => ({
  firebaseAuthService: { getIdToken: jest.fn().mockResolvedValue('test-token') },
}));


const coords = { latitude: 12.9716, longitude: 77.5946 };
const destination = { latitude: 12.985, longitude: 77.605 };

function jsonResponse(body: any) {
  return { ok: true, status: 200, json: async () => body } as any;
}

function errorResponse(status = 503) {
  return { ok: false, status, json: async () => ({}) } as any;
}

describe('safeRouteService', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    (firebaseAuthService.getIdToken as jest.Mock).mockResolvedValue('test-token');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalFetch) {
      globalThis.fetch = originalFetch;
    } else {
      delete (globalThis as any).fetch;
    }
  });

  it('parses live nearby places returned by the backend', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({
        source: 'overpass:overpass-api.de',
        fetched_at: '2026-10-06T12:00:00+00:00',
        places: [
          {
            id: 'police:node:1',
            kind: 'police',
            name: 'Cubbon Park Police Station',
            lat: 12.98,
            lng: 77.6,
            distance_m: 656,
            address: 'Park Road',
          },
          {
            id: 'hospital:node:2',
            kind: 'hospital',
            name: 'City Hospital',
            lat: 12.99,
            lng: 77.61,
            distance_m: 1400,
          },
        ],
      })
    );
    (globalThis as any).fetch = fetchMock;

    const result = await safeRouteService.fetchNearbySafePlaces(coords);

    expect(String(fetchMock.mock.calls[0][0])).toContain('/places/nearby');
    expect(String(fetchMock.mock.calls[0][0])).toContain('lat=12.9716');
    expect(result.source).toBe('overpass');
    expect(result.places).toHaveLength(2);
    expect(result.places[0].kind).toBe('police');
    expect(result.places[0].formattedDistance).toBe('656 m');
    expect(result.places[1].formattedDistance).toBe('1.4 km');
  });

  it('falls back to the device-side Overpass lookup when the backend is down', async () => {
    (globalThis as any).fetch = jest.fn().mockRejectedValue(new Error('network down'));
    jest.spyOn(nearbyPlacesService, 'findNearbyPoliceStations').mockResolvedValue([
      {
        id: '101',
        name: 'Indiranagar Police Station',
        kind: 'police',
        distanceKm: 0.45,
        formattedDistance: '450 m',
        address: '100 Ft Road',
        latitude: 12.975,
        longitude: 77.598,
        phone: '112',
        directionsUrl: 'https://maps.google.com/?q=12.975,77.598',
      },
    ]);
    jest.spyOn(nearbyPlacesService, 'findNearbyHospitals').mockResolvedValue([]);

    const result = await safeRouteService.fetchNearbySafePlaces(coords);

    expect(result.source).toBe('device');
    expect(result.places).toHaveLength(1);
    expect(result.places[0].kind).toBe('police');
    expect(result.places[0].distanceM).toBe(450);
  });

  it('attaches the bearer token and uses the /api/v1 base URL', async () => {
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({ source: 'cache', places: [] }));
    (globalThis as any).fetch = fetchMock;
    jest.spyOn(nearbyPlacesService, 'findNearbyPoliceStations').mockResolvedValue([]);
    jest.spyOn(nearbyPlacesService, 'findNearbyHospitals').mockResolvedValue([]);

    await safeRouteService.fetchNearbySafePlaces(coords);

    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/v1/places/nearby');
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer test-token');
  });

  it('returns an unavailable result when every source fails', async () => {
    (globalThis as any).fetch = jest.fn().mockRejectedValue(new Error('network down'));
    jest.spyOn(nearbyPlacesService, 'findNearbyPoliceStations').mockResolvedValue([]);
    jest.spyOn(nearbyPlacesService, 'findNearbyHospitals').mockResolvedValue([]);

    const result = await safeRouteService.fetchNearbySafePlaces(coords);

    expect(result).toEqual({ places: [], source: 'unavailable' });
  });

  it('parses ranked real road routes from the backend', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({
        source: 'osrm:routing.openstreetmap.de',
        poi_source_count: 150,
        routes: [
          {
            id: 'rt1',
            label: 'Safest route to Home',
            detail: '13 safe facilities within 150 m of this path',
            risk: 'low',
            score: 95.6,
            distance_m: 2286,
            duration_s: 1833,
            poi_count: 13,
            detour_ratio: 1.22,
            reasons: ['13 safe facilities within 150 m of this path', 'Indirect path (1.22x)'],
            points: [
              [12.9716, 77.5946],
              [12.98, 77.6],
              [12.985, 77.605],
            ],
          },
        ],
      })
    );
    (globalThis as any).fetch = fetchMock;

    const result = await safeRouteService.fetchSafeRoutes({
      origin: coords,
      destination,
      destinationName: 'Home',
    });

    expect(String(fetchMock.mock.calls[0][0])).toContain('/places/safe-routes');
    expect(String(fetchMock.mock.calls[0][0])).toContain('destination_name=Home');
    expect(result).not.toBeNull();
    expect(result!.source).toBe('osrm:routing.openstreetmap.de');
    expect(result!.routes).toHaveLength(1);
    expect(result!.routes[0].risk).toBe('low');
    expect(result!.routes[0].durationS).toBe(1833);
    expect(result!.routes[0].points).toHaveLength(3);
    expect(result!.routes[0].points[0]).toEqual([12.9716, 77.5946]);
  });

  it('returns null when routing is unavailable so callers keep offline geometry', async () => {
    (globalThis as any).fetch = jest.fn().mockResolvedValue(errorResponse(503));

    const result = await safeRouteService.fetchSafeRoutes({ origin: coords, destination });

    expect(result).toBeNull();
  });
});
