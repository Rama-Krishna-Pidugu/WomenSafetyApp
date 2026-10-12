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
jest.mock('../../../services/evidenceUploadService', () => ({
  getUploadQueue: jest.fn(),
}));

import { privacyApi } from '../privacyApi';
import { getUploadQueue } from '../../../services/evidenceUploadService';
import { RecordingsScreen } from '../RecordingsScreen';

const api = privacyApi as unknown as Record<string, jest.Mock>;

beforeEach(() => {
  Object.values(api).forEach((m) => m.mockReset());
  api.status.mockResolvedValue({ admin_access: [], promises: [] });
  (getUploadQueue as jest.Mock).mockResolvedValue([]);
});
afterEach(cleanup);

const base = { incident_id: 'inc', status: 'uploaded', created_at: '2030-01-01T10:00:00Z', expires_in: 10800 };

describe('RecordingsScreen evidence list', () => {
  it('shows kind badges, faces detected, size and unknown-face label', async () => {
    api.myEvidence.mockResolvedValue([
      { ...base, id: 'p1', kind: 'photo', url: 'https://x/p1', size_bytes: 2048, faces_detected: 2 },
      { ...base, id: 'f1', kind: 'intruder_face', url: 'https://x/f1', size_bytes: 1024 },
      { ...base, id: 'v1', kind: 'video', url: 'https://x/v1', size_bytes: 5 * 1024 * 1024, duration_sec: 65 },
    ]);
    await render(<RecordingsScreen onVerifyThen={jest.fn()} />);
    await waitFor(() => expect(screen.getByText('Unknown face')).toBeTruthy());
    expect(screen.getByText('2 faces detected')).toBeTruthy();
    expect(screen.getByText(/5\.0 MB/)).toBeTruthy();
    expect(screen.getByLabelText('Play video')).toBeTruthy();
  });

  it('merges not-yet-uploaded queue items as "Waiting for internet"', async () => {
    api.myEvidence.mockResolvedValue([]);
    (getUploadQueue as jest.Mock).mockResolvedValue([
      { jobId: 'j1', incidentId: 'inc', kind: 'video', sizeBytes: 1000, createdAt: Date.now(), status: 'queued' },
      { jobId: 'j2', incidentId: 'inc', kind: 'photo', sizeBytes: 1000, createdAt: Date.now(), status: 'done' },
    ]);
    await render(<RecordingsScreen onVerifyThen={jest.fn()} />);
    await waitFor(() => expect(screen.getByText('Waiting for internet')).toBeTruthy());
    expect(screen.getAllByText('Waiting for internet')).toHaveLength(1);
  });

  it('delete asks for confirmation, then deletes through the API after verification', async () => {
    api.myEvidence.mockResolvedValue([{ ...base, id: 'p1', kind: 'photo', url: 'https://x/p1' }]);
    api.deleteEvidence.mockResolvedValue(undefined);
    const onVerifyThen = jest.fn();
    await render(<RecordingsScreen onVerifyThen={onVerifyThen} />);
    await waitFor(() => expect(screen.getByLabelText('Delete photo')).toBeTruthy());
    await act(async () => fireEvent.press(screen.getByLabelText('Delete photo')));
    await act(async () => fireEvent.press(screen.getByText('Delete')));
    await act(async () => onVerifyThen.mock.calls[0][0]());
    expect(api.deleteEvidence).toHaveBeenCalledWith('p1');
  });
});
