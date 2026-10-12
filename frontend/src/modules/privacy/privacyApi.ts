/** Client for the user-facing privacy endpoints (/me/*) and the caller's own evidence. */
// lazy: keeps screens that merely import this module free of the auth stack at load time
const apiClient = {
  get: (...a: any[]) => require('../../api/apiClient').apiClient.get(...a),
  post: (...a: any[]) => require('../../api/apiClient').apiClient.post(...a),
  delete: (...a: any[]) => require('../../api/apiClient').apiClient.delete(...a),
};

export interface ActivityRow {
  id?: string;
  at: string;
  module?: number;
  module_label: string;
  title: string;
  by: 'you' | 'system' | 'safety_team';
  level?: string;
}

export interface PrivacyGrant {
  incident_id: string;
  scope: string;
  expires_at: string;
  reason?: string;
}

export interface PrivacyStatus {
  admin_access: PrivacyGrant[];
  promises: string[];
}

export interface MyEvidence {
  id: string;
  incident_id: string;
  kind: 'photo' | 'video' | 'audio' | 'intruder_face';
  status: string;
  created_at?: string | null;
  /** Legacy field; the endpoint now returns `url`. */
  download_url?: string | null;
  /** Presigned GET url, valid `expires_in` seconds (3 h). */
  url?: string | null;
  expires_at?: string | null;
  expires_in?: number | null;
  size_bytes?: number | null;
  content_type?: string | null;
  faces_detected?: number | null;
  duration_sec?: number | null;
}

export const privacyApi = {
  async activity(opts: { module?: number; before?: string; limit?: number } = {}): Promise<ActivityRow[]> {
    const res = await apiClient.get('/api/v1/me/activity', {
      params: { module: opts.module, before: opts.before, limit: opts.limit ?? 50 },
    });
    return res.data?.activity ?? [];
  },

  async status(): Promise<PrivacyStatus> {
    const res = await apiClient.get('/api/v1/me/privacy');
    return { admin_access: res.data?.admin_access ?? [], promises: res.data?.promises ?? [] };
  },

  async revoke(incidentId: string): Promise<void> {
    await apiClient.post(`/api/v1/me/privacy/revoke/${encodeURIComponent(incidentId)}`);
  },

  async myEvidence(opts: { limit?: number; offset?: number; incidentId?: string; kind?: string } = {}): Promise<MyEvidence[]> {
    const res = await apiClient.get('/api/v1/evidence/mine', {
      params: { limit: opts.limit ?? 50, incident_id: opts.incidentId, kind: opts.kind },
    });
    // The endpoint returns {items:[...]}; older deployments returned a bare list.
    const body = res.data;
    return Array.isArray(body) ? body : body?.items ?? [];
  },

  async deleteEvidence(id: string): Promise<void> {
    await apiClient.delete(`/api/v1/evidence/${encodeURIComponent(id)}`);
  },

  async deleteIncidentEvidence(incidentId: string): Promise<void> {
    await apiClient.delete('/api/v1/evidence', { params: { incident_id: incidentId } });
  },
};
