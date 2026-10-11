/**
 * Nearby Places Service — Real GPS Police & Hospital Discovery
 * Delegates to the shared Module 13 Overpass pipeline using device coordinates,
 * calculates exact Haversine distance, and formats structured responses.
 *
 * Zero mock/fabrication policy: strictly computes real distance and location data.
 * Gracefully handles GPS failure, network failure, empty records, and missing station names.
 */

import { Coordinates } from '../types/location.types';
import { logger } from '../../../utils/logger';
import { emergencyServicesService } from '../../../services/emergency/emergencyServicesService';

export interface NearbyPlace {
  id: string;
  name: string;
  kind: 'police' | 'hospital';
  distanceKm: number;
  formattedDistance: string;
  address: string;
  latitude: number;
  longitude: number;
  phone?: string;
  directionsUrl: string;
}

export type PlacesLookupStatus =
  | 'SUCCESS'
  | 'NO_GPS'
  | 'NETWORK_ERROR'
  | 'NO_RECORDS';

export interface NearbyPlacesLookupResult {
  places: NearbyPlace[];
  status: PlacesLookupStatus;
  errorMessage?: string;
  fallbackMapsUrl?: string;
}

export class NearbyPlacesService {
  private static instance: NearbyPlacesService;

  private constructor() {
    logger.info('[NearbyPlacesService] Initialized.');
  }

  public static getInstance(): NearbyPlacesService {
    if (!NearbyPlacesService.instance) {
      NearbyPlacesService.instance = new NearbyPlacesService();
    }
    return NearbyPlacesService.instance;
  }

  /**
   * Calculates Haversine distance in kilometers between two GPS coordinates
   */
  public calculateDistanceKm(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number
  ): number {
    const R = 6371; // Earth radius in km
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return parseFloat((R * c).toFixed(2));
  }

  /**
   * Fetch nearby police stations with comprehensive status and fallback info
   */
  public async findNearbyPoliceStationsWithStatus(
    coords?: Coordinates | null,
    radiusMeters: number = 8000
  ): Promise<NearbyPlacesLookupResult> {
    if (!coords || typeof coords.latitude !== 'number' || typeof coords.longitude !== 'number') {
      return {
        places: [],
        status: 'NO_GPS',
        errorMessage: 'GPS coordinates unavailable',
        fallbackMapsUrl: 'https://www.google.com/maps/search/police+station',
      };
    }

    try {
      const places = await this.queryPlaces(coords, 'police', radiusMeters);
      if (places.length === 0) {
        return {
          places: [],
          status: 'NO_RECORDS',
          fallbackMapsUrl: `https://www.google.com/maps/search/police+station/@${coords.latitude},${coords.longitude},14z`,
        };
      }
      return {
        places,
        status: 'SUCCESS',
      };
    } catch (err: any) {
      logger.warn(`[NearbyPlacesService] Police lookup network error: ${err?.message || err}`);
      return {
        places: [],
        status: 'NETWORK_ERROR',
        errorMessage: err?.message || 'Network error',
        fallbackMapsUrl: `https://www.google.com/maps/search/police+station/@${coords.latitude},${coords.longitude},14z`,
      };
    }
  }

  /**
   * Fetch nearby police stations from OpenStreetMap Overpass API based on real GPS coordinates
   */
  public async findNearbyPoliceStations(
    coords: Coordinates,
    radiusMeters: number = 8000
  ): Promise<NearbyPlace[]> {
    const result = await this.findNearbyPoliceStationsWithStatus(coords, radiusMeters);
    return result.places;
  }

  /**
   * Fetch nearby hospitals with status and fallback info
   */
  public async findNearbyHospitalsWithStatus(
    coords?: Coordinates | null,
    radiusMeters: number = 8000
  ): Promise<NearbyPlacesLookupResult> {
    if (!coords || typeof coords.latitude !== 'number' || typeof coords.longitude !== 'number') {
      return {
        places: [],
        status: 'NO_GPS',
        errorMessage: 'GPS coordinates unavailable',
        fallbackMapsUrl: 'https://www.google.com/maps/search/hospital',
      };
    }

    try {
      const places = await this.queryPlaces(coords, 'hospital', radiusMeters);
      if (places.length === 0) {
        return {
          places: [],
          status: 'NO_RECORDS',
          fallbackMapsUrl: `https://www.google.com/maps/search/hospital/@${coords.latitude},${coords.longitude},14z`,
        };
      }
      return {
        places,
        status: 'SUCCESS',
      };
    } catch (err: any) {
      logger.warn(`[NearbyPlacesService] Hospital lookup network error: ${err?.message || err}`);
      return {
        places: [],
        status: 'NETWORK_ERROR',
        errorMessage: err?.message || 'Network error',
        fallbackMapsUrl: `https://www.google.com/maps/search/hospital/@${coords.latitude},${coords.longitude},14z`,
      };
    }
  }

  /**
   * Fetch nearby hospitals from OpenStreetMap Overpass API based on real GPS coordinates
   */
  public async findNearbyHospitals(
    coords: Coordinates,
    radiusMeters: number = 8000
  ): Promise<NearbyPlace[]> {
    const result = await this.findNearbyHospitalsWithStatus(coords, radiusMeters);
    return result.places;
  }

  /**
   * Internal query method throwing network errors for status classification
   */
  private async queryPlaces(
    coords: Coordinates,
    kind: 'police' | 'hospital',
    radiusMeters: number
  ): Promise<NearbyPlace[]> {
    const services = await emergencyServicesService.getNearbyServices({
      latitude: coords.latitude,
      longitude: coords.longitude,
      radiusMeters,
      category: kind === 'police' ? 'POLICE' : 'HOSPITAL',
    });

    const fallbackName = kind === 'police' ? 'Police Station (Unnamed facility)' : 'Hospital (Unnamed facility)';

    const mapped = services.map((svc) => {
      const distance = svc.distanceKm;
      return {
        id: svc.id,
        name: (svc.name && svc.name.trim()) ? svc.name.trim() : fallbackName,
        kind,
        distanceKm: distance,
        formattedDistance: distance < 1 ? `${Math.round(distance * 1000)} m` : `${distance} km`,
        address: svc.address || `${svc.latitude.toFixed(4)}, ${svc.longitude.toFixed(4)}`,
        latitude: svc.latitude,
        longitude: svc.longitude,
        phone: svc.phone,
        directionsUrl: `https://www.google.com/maps/dir/?api=1&destination=${svc.latitude},${svc.longitude}`,
      };
    });

    // Ensure sorted by closest distance
    mapped.sort((a, b) => a.distanceKm - b.distanceKm);

    return mapped.slice(0, 3);
  }

  /**
   * Format structured Police response matching user specification
   */
  public formatPoliceResponse(
    places: NearbyPlace[],
    currentAddress?: string,
    currentCoords?: Coordinates,
    status?: PlacesLookupStatus,
    fallbackMapsUrl?: string
  ): string {
    const locationText = currentAddress || (currentCoords ? `${currentCoords.latitude.toFixed(4)}, ${currentCoords.longitude.toFixed(4)}` : 'your current location');
    const mapsUrl = fallbackMapsUrl || (currentCoords ? `https://www.google.com/maps/search/police+station/@${currentCoords.latitude},${currentCoords.longitude},14z` : 'https://www.google.com/maps/search/police+station');

    if (status === 'NO_GPS') {
      return `POLICE INFORMATION\n\nGPS location is currently unavailable.\n\nEmergency Helpline:\nDial 112 or 100 for instant police dispatch — dispatch does not depend on this lookup.\n\nFallback Maps Search:\nSearch nearby police stations on Google Maps: ${mapsUrl}`;
    }

    if (status === 'NETWORK_ERROR') {
      return `POLICE INFORMATION\n\nUnable to retrieve police stations due to network timeout or offline connectivity.\n\nEmergency Helpline:\nDial 112 or 100 for instant police dispatch — dispatch does not depend on this lookup.\n\nFallback Maps Search:\nSearch nearby police stations on Google Maps: ${mapsUrl}`;
    }

    if (!places || places.length === 0) {
      return `POLICE INFORMATION\n\nNo police stations found near ${locationText} in OpenStreetMap.\n\nEmergency Helpline:\nDial 112 or 100 for instant police dispatch — dispatch does not depend on this lookup.\n\nFallback Maps Search:\nSearch nearby police stations on Google Maps: ${mapsUrl}`;
    }

    if (places.length === 1) {
      const p = places[0];
      return `POLICE INFORMATION\n\nNearest police station:\n${p.name}\n\nDistance:\n${p.formattedDistance}\n\nLocation:\n${p.address}\n\nEmergency Helpline:\n${p.phone || '112 / 100'}`;
    }

    let out = `POLICE INFORMATION\n\n`;
    places.forEach((p, idx) => {
      out += `${idx + 1}. ${p.name}\n   Distance: ${p.formattedDistance}\n   Location: ${p.address}\n   Contact: ${p.phone || '112'}\n\n`;
    });
    return out.trim();
  }

  /**
   * Format structured Hospital response matching user specification
   */
  public formatHospitalResponse(
    places: NearbyPlace[],
    currentAddress?: string,
    currentCoords?: Coordinates,
    status?: PlacesLookupStatus,
    fallbackMapsUrl?: string
  ): string {
    const locationText = currentAddress || (currentCoords ? `${currentCoords.latitude.toFixed(4)}, ${currentCoords.longitude.toFixed(4)}` : 'your current location');
    const mapsUrl = fallbackMapsUrl || (currentCoords ? `https://www.google.com/maps/search/hospital/@${currentCoords.latitude},${currentCoords.longitude},14z` : 'https://www.google.com/maps/search/hospital');

    if (status === 'NO_GPS') {
      return `HOSPITAL & MEDICAL AID\n\nGPS location is currently unavailable.\n\nEmergency Ambulance:\nDial 108 or 102 for emergency medical services — dispatch does not depend on this lookup.\n\nFallback Maps Search:\nSearch nearby hospitals on Google Maps: ${mapsUrl}`;
    }

    if (status === 'NETWORK_ERROR') {
      return `HOSPITAL & MEDICAL AID\n\nUnable to retrieve hospitals due to network timeout or offline connectivity.\n\nEmergency Ambulance:\nDial 108 or 102 for emergency medical services — dispatch does not depend on this lookup.\n\nFallback Maps Search:\nSearch nearby hospitals on Google Maps: ${mapsUrl}`;
    }

    if (!places || places.length === 0) {
      return `HOSPITAL & MEDICAL AID\n\nNo hospitals found near ${locationText} in OpenStreetMap.\n\nEmergency Ambulance:\nDial 108 or 102 for emergency medical services — dispatch does not depend on this lookup.\n\nFallback Maps Search:\nSearch nearby hospitals on Google Maps: ${mapsUrl}`;
    }

    if (places.length === 1) {
      const p = places[0];
      return `HOSPITAL & MEDICAL AID\n\nNearest hospital:\n${p.name}\n\nDistance:\n${p.formattedDistance}\n\nLocation:\n${p.address}\n\nEmergency Ambulance:\n${p.phone || '108 / 102'}`;
    }

    let out = `HOSPITAL & MEDICAL AID\n\n`;
    places.forEach((p, idx) => {
      out += `${idx + 1}. ${p.name}\n   Distance: ${p.formattedDistance}\n   Location: ${p.address}\n   Ambulance: ${p.phone || '108'}\n\n`;
    });
    return out.trim();
  }
}

export const nearbyPlacesService = NearbyPlacesService.getInstance();
