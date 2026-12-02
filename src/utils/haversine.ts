// Haversine great-circle distance utility for location-based hotel search.
//
// Earth mean radius: 6371 km. Returns null when any coordinate is missing or
// non-finite so callers can decide whether to drop or defer a hotel.

const EARTH_RADIUS_KM = 6371;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Calculate the great-circle distance between two points on Earth using the
 * Haversine formula. Returns distance in kilometers, or null if any
 * coordinate is missing or invalid.
 */
export function haversineDistanceKm(
  lat1: number | null | undefined,
  lon1: number | null | undefined,
  lat2: number | null | undefined,
  lon2: number | null | undefined,
): number | null {
  if (
    lat1 == null || lon1 == null || lat2 == null || lon2 == null ||
    !Number.isFinite(lat1) || !Number.isFinite(lon1) ||
    !Number.isFinite(lat2) || !Number.isFinite(lon2)
  ) {
    return null;
  }

  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Application-level location search payload. Never forwarded to TBO — the
 * backend strips it before calling the TBO search API.
 */
export interface LocationSearch {
  SearchType: "Nearby";
  LocationName: string;
  Latitude: number;
  Longitude: number;
  RadiusKm: number;
}
