jest.mock('../../../api/apiClient', () => ({ apiClient: { get: jest.fn(), post: jest.fn(), delete: jest.fn() } }));
import { apiClient } from '../../../api/apiClient';
import { privacyApi } from '../privacyApi';

const c = apiClient as unknown as { get: jest.Mock; post: jest.Mock; delete: jest.Mock };
beforeEach(() => Object.values(c).forEach((m) => m.mockReset()));

describe('privacyApi', () => {
  it('loads activity with the before cursor', async () => {
    c.get.mockResolvedValue({ data: { activity: [{ at: 'x', title: 't', by: 'you', module_label: 'Evidence' }] } });
    const rows = await privacyApi.activity({ before: '2030-01-01' });
    expect(c.get).toHaveBeenCalledWith('/api/v1/me/activity', { params: { module: undefined, before: '2030-01-01', limit: 50 } });
    expect(rows).toHaveLength(1);
  });

  it('reads privacy status and revokes', async () => {
    c.get.mockResolvedValue({ data: { admin_access: [{ incident_id: 'i', expires_at: 'e' }], promises: ['p'] } });
    expect((await privacyApi.status()).admin_access).toHaveLength(1);
    await privacyApi.revoke('inc 1');
    expect(c.post).toHaveBeenCalledWith('/api/v1/me/privacy/revoke/inc%201');
  });

  it('lists own evidence and deletes one or all for an incident', async () => {
    c.get.mockResolvedValue({ data: { items: [{ id: 'a' }] } });
    expect(await privacyApi.myEvidence()).toEqual([{ id: 'a' }]);
    expect(c.get).toHaveBeenCalledWith('/api/v1/evidence/mine', { params: { limit: 50 } });
    c.get.mockResolvedValue({ data: [{ id: 'b' }] });
    expect(await privacyApi.myEvidence()).toEqual([{ id: 'b' }]);
    await privacyApi.deleteEvidence('a');
    expect(c.delete).toHaveBeenCalledWith('/api/v1/evidence/a');
    await privacyApi.deleteIncidentEvidence('inc');
    expect(c.delete).toHaveBeenCalledWith('/api/v1/evidence', { params: { incident_id: 'inc' } });
  });
});
