/**
 * Central API Endpoint Definitions
 * Only routes that exist in backend/app/api/v1 are listed here.
 */

export const API_ENDPOINTS = {
  // Health
  HEALTH: '/api/v1/health',

  // Emergency (backend/app/api/v1/emergency)
  EMERGENCY_CONTACTS: '/api/v1/emergency/contacts',
  EMERGENCY_SOS_TRIGGER: '/api/v1/emergency/sos/trigger',
  EMERGENCY_INCIDENTS_SYNC: '/api/v1/emergency/incidents/sync',
  EMERGENCY_INCIDENTS_HISTORY: '/api/v1/emergency/incidents/history',

  // Incident Timeline — Module 19
  INCIDENTS: '/api/v1/incidents',

  // Evidence — Module 6/7/17 (presigned S3 upload)
  EVIDENCE: '/api/v1/evidence',
  EVIDENCE_PRESIGN: '/api/v1/evidence/presign',
  evidenceComplete: (evidenceId: string) => `/api/v1/evidence/${encodeURIComponent(evidenceId)}/complete`,
  evidenceFail: (evidenceId: string) => `/api/v1/evidence/${encodeURIComponent(evidenceId)}/fail`,
  evidenceById: (evidenceId: string) => `/api/v1/evidence/${encodeURIComponent(evidenceId)}`,

  // Notifications
  NOTIFICATIONS_SEND: '/api/v1/notifications/send',

  // Safe Journey (docs/superpowers/specs/2026-10-09-safe-journey-design.md)
  JOURNEYS: '/api/v1/journeys',
  journeyById: (id: string) => `/api/v1/journeys/${encodeURIComponent(id)}`,
  journeyPing: (id: string) => `/api/v1/journeys/${encodeURIComponent(id)}/ping`,
  journeyEvents: (id: string) => `/api/v1/journeys/${encodeURIComponent(id)}/events`,
  journeyEscalate: (id: string) => `/api/v1/journeys/${encodeURIComponent(id)}/escalate`,
  journeyEnd: (id: string) => `/api/v1/journeys/${encodeURIComponent(id)}/end`,

  // Behavior analysis — Module 18
  BEHAVIOR_EVENTS: '/api/v1/behavior/events',

  // Stable tracking links
  TRACKING_LINKS: '/api/v1/tracking/links',
  TRACKING_BASE_URL: '/api/v1/tracking/base-url',

  // Auth
  AUTH_VERIFY_TOKEN: '/api/v1/auth/verify-token',
} as const;
