const mockGet = jest.fn();
jest.mock('../../../api/apiClient', () => ({ apiClient: { get: (...a: unknown[]) => mockGet(...a) } }));
jest.mock('@react-native-async-storage/async-storage', () => {
  const store: Record<string, string> = {};
  return {
    __esModule: true,
    default: {
      getItem: jest.fn(async (k: string) => store[k] ?? null),
      setItem: jest.fn(async (k: string, v: string) => { store[k] = v; }),
    },
  };
});

import { searchDestinations, getRecentDestinations, rememberDestination } from './placeSearchService';

describe('placeSearchService', () => {
  beforeEach(() => mockGet.mockReset());

  it('skips the network for very short queries', async () => {
    expect(await searchDestinations(' a ')).toEqual([]);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('maps backend places and drops entries without coordinates', async () => {
    mockGet.mockResolvedValue({ data: { places: [
      { id: 1, name: 'Central Mall', address: 'MG Road, Pune', lat: 18.5, lng: 73.8 },
      { id: 2, name: 'Bad', lat: null, lng: 1 },
    ] } });
    const r = await searchDestinations('central', { lat: 18.5, lng: 73.8 });
    expect(r).toEqual([{ id: '1', name: 'Central Mall', address: 'MG Road, Pune', lat: 18.5, lng: 73.8 }]);
    expect(mockGet).toHaveBeenCalledWith('/places/search', expect.objectContaining({ params: { q: 'central', lat: 18.5, lng: 73.8 } }));
  });

  it('returns [] when the request fails', async () => {
    mockGet.mockRejectedValue(new Error('offline'));
    expect(await searchDestinations('central')).toEqual([]);
  });

  it('remembers recent destinations without duplicates', async () => {
    const d = { id: '1', name: 'A', address: '', lat: 1, lng: 2 };
    await rememberDestination(d);
    await rememberDestination({ ...d, name: 'A again' });
    const recent = await getRecentDestinations();
    expect(recent).toHaveLength(1);
    expect(recent[0].name).toBe('A again');
  });
});
