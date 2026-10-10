import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react-native';

jest.mock('../privacyApi', () => ({
  privacyApi: {
    activity: jest.fn(),
    status: jest.fn(),
    revoke: jest.fn(),
    myEvidence: jest.fn(),
    deleteEvidence: jest.fn(),
    deleteIncidentEvidence: jest.fn(),
  },
}));

import { privacyApi } from '../privacyApi';
import { ActivityLogScreen } from '../ActivityLogScreen';
import { RecordingsScreen } from '../RecordingsScreen';
import { PrivacyStatusCard } from '../PrivacyStatusCard';
import * as capture from '../safetyPhotoCapture';

const api = privacyApi as unknown as Record<string, jest.Mock>;

beforeEach(() => {
  Object.values(api).forEach((m) => m.mockReset());
  api.status.mockResolvedValue({ admin_access: [], promises: ['Your face is stored only as a template.'] });
});
afterEach(cleanup);

describe('ActivityLogScreen', () => {
  it('shows loading then empty state', async () => {
    let release: (v: unknown[]) => void = () => undefined;
    api.activity.mockReturnValue(new Promise((r) => (release = r)));
    await render(<ActivityLogScreen />);
    expect(screen.getByText('Loading your activity...')).toBeTruthy();
    await act(async () => release([]));
    await waitFor(() => expect(screen.getByText('No activity yet')).toBeTruthy());
  });

  it('shows an error state with retry', async () => {
    api.activity.mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce([]);
    await render(<ActivityLogScreen />);
    await waitFor(() => expect(screen.getByText('Could not load activity')).toBeTruthy());
    await act(async () => fireEvent.press(screen.getByText('Try again')));
    await waitFor(() => expect(screen.getByText('No activity yet')).toBeTruthy());
  });

  it('lists rows, filters by module label and pages with before', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({
      id: `r${i}`,
      at: `2030-01-01T00:${String(59 - i).padStart(2, '0')}:00Z`,
      module_label: i === 0 ? 'Evidence' : 'Journey',
      title: i === 0 ? 'Safety team viewed a photo' : `Event ${i}`,
      by: i === 0 ? 'safety_team' : 'you',
    }));
    api.activity.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
    await render(<ActivityLogScreen />);
    await waitFor(() => expect(screen.getByText('Safety team viewed a photo')).toBeTruthy());
    expect(screen.getByText('Safety team')).toBeTruthy();
    await act(async () => fireEvent.press(screen.getAllByText('Evidence')[0]));
    expect(screen.queryByText('Event 1')).toBeNull();
    await act(async () => fireEvent.press(screen.getByText('Load more')));
    expect(api.activity).toHaveBeenLastCalledWith({ limit: 50, before: rows[49].at });
  });
});

describe('PrivacyStatusCard', () => {
  it('says the safety team has no access', async () => {
    await render(<PrivacyStatusCard />);
    await waitFor(() => expect(screen.getByText('Safety team has no access to your data')).toBeTruthy());
    expect(screen.getByText(/stored only as a template/)).toBeTruthy();
  });

  it('shows the open window with a Revoke button', async () => {
    api.status
      .mockResolvedValueOnce({
        admin_access: [{ incident_id: 'inc', scope: 'photos', expires_at: new Date(Date.now() + 600000).toISOString() }],
        promises: [],
      })
      .mockResolvedValueOnce({ admin_access: [], promises: [] });
    api.revoke.mockResolvedValue(undefined);
    await render(<PrivacyStatusCard />);
    await waitFor(() => expect(screen.getByText(/Safety team can view your photos until/)).toBeTruthy());
    await act(async () => fireEvent.press(screen.getByText('Revoke')));
    expect(api.revoke).toHaveBeenCalledWith('inc');
    await waitFor(() => expect(screen.getByText('Safety team has no access to your data')).toBeTruthy());
  });

  it('revoking also stops local photo capture', async () => {
    api.status
      .mockResolvedValueOnce({
        admin_access: [{ incident_id: 'inc', scope: 'photos', expires_at: new Date(Date.now() + 600000).toISOString() }],
        promises: [],
      })
      .mockResolvedValueOnce({ admin_access: [], promises: [] });
    api.revoke.mockResolvedValue(undefined);
    jest.spyOn(capture, 'getCaptureState').mockReturnValue({ active: true, incidentId: 'inc', photos: 1, startedAt: 1 } as any);
    const stop = jest.spyOn(capture, 'stopSafetyPhotoCapture').mockImplementation(() => {});
    await render(<PrivacyStatusCard />);
    await waitFor(() => expect(screen.getByText('Revoke')).toBeTruthy());
    await act(async () => fireEvent.press(screen.getByText('Revoke')));
    expect(stop).toHaveBeenCalledWith('revoked');
    jest.restoreAllMocks();
  });

  it('shows an error when status fails', async () => {
    api.status.mockRejectedValue(new Error('x'));
    await render(<PrivacyStatusCard />);
    await waitFor(() => expect(screen.getByText(/Could not load your privacy status/)).toBeTruthy());
  });
});

describe('RecordingsScreen', () => {
  const photo = {
    id: 'e1',
    incident_id: 'inc',
    kind: 'photo',
    status: 'uploaded',
    created_at: '2030-01-01T10:00:00Z',
    download_url: 'https://x/y',
  };

  it('empty state', async () => {
    api.myEvidence.mockResolvedValueOnce([]);
    await render(<RecordingsScreen onVerifyThen={jest.fn()} />);
    await waitFor(() => expect(screen.getByText('No recordings')).toBeTruthy());
  });

  it('error state', async () => {
    api.myEvidence.mockRejectedValueOnce(new Error('x'));
    await render(<RecordingsScreen onVerifyThen={jest.fn()} />);
    await waitFor(() => expect(screen.getByText('Something went wrong')).toBeTruthy());
  });

  it('delete is gated: nothing is deleted until the verified action runs', async () => {
    api.myEvidence.mockResolvedValue([photo]);
    api.deleteEvidence.mockResolvedValue(undefined);
    const onVerifyThen = jest.fn();
    await render(<RecordingsScreen onVerifyThen={onVerifyThen} />);
    await waitFor(() => expect(screen.getByLabelText('Delete photo')).toBeTruthy());
    await act(async () => fireEvent.press(screen.getByLabelText('Delete photo')));
    expect(screen.getByText('Delete 1 photo?')).toBeTruthy();
    expect(onVerifyThen).not.toHaveBeenCalled(); // confirmation first
    await act(async () => fireEvent.press(screen.getByText('Delete')));
    expect(onVerifyThen).toHaveBeenCalledTimes(1);
    expect(api.deleteEvidence).not.toHaveBeenCalled(); // face verification has not happened
    await act(async () => onVerifyThen.mock.calls[0][0]()); // verification succeeded
    expect(api.deleteEvidence).toHaveBeenCalledWith('e1');
    await waitFor(() => expect(screen.getByText('No recordings')).toBeTruthy());
    expect(screen.getByText('1 recording deleted')).toBeTruthy();
  });

  it('delete all for an incident is gated too', async () => {
    api.myEvidence.mockResolvedValue([photo]);
    const onVerifyThen = jest.fn();
    await render(<RecordingsScreen onVerifyThen={onVerifyThen} />);
    await waitFor(() => expect(screen.getByText('Delete all')).toBeTruthy());
    await act(async () => fireEvent.press(screen.getByText('Delete all')));
    expect(screen.getByText('Delete 1 photo from this emergency?')).toBeTruthy();
    await act(async () => fireEvent.press(screen.getByText('Delete')));
    expect(onVerifyThen).toHaveBeenCalledTimes(1);
    expect(api.deleteIncidentEvidence).not.toHaveBeenCalled(); // failed verification never invokes the action
    api.deleteIncidentEvidence.mockResolvedValue(undefined);
    await act(async () => onVerifyThen.mock.calls[0][0]());
    expect(api.deleteIncidentEvidence).toHaveBeenCalledWith('inc');
  });
});
