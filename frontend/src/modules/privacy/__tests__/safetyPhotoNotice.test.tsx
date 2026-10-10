import { StyleSheet } from 'react-native';
import { act, render, screen, fireEvent } from '@testing-library/react-native';

declare const require: (m: string) => any;
declare const __dirname: string;
const fs = require('fs');
const path = require('path');

jest.mock('../privacyApi', () => ({ privacyApi: { revoke: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../../evidence/evidenceCameraHost', () => ({ captureEvidencePhoto: jest.fn() }), { virtual: true });

import { SafetyPhotoNotice } from '../SafetyPhotoNotice';
import * as capture from '../safetyPhotoCapture';

describe('SafetyPhotoNotice', () => {
  it('is rendered after the navigator in RootStack so it paints above screens', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../../navigation/RootStack.tsx'), 'utf8');
    expect(src.indexOf('<SafetyPhotoNotice />')).toBeGreaterThan(src.indexOf('</Stack.Navigator>\n      {/*'));
    expect(src.indexOf('<SafetyPhotoNotice />')).toBeGreaterThan(src.lastIndexOf('<Stack.Navigator'));
  });

  it('has a z-index and elevation above the screens', async () => {
    jest.spyOn(capture, 'getCaptureState').mockReturnValue({ active: true, incidentId: 'i', photos: 0, startedAt: 1 } as any);
    await render(<SafetyPhotoNotice />);
    const wrap = screen.getByTestId('safety-photo-notice');
    const style = StyleSheet.flatten(wrap.props.style);
    expect(style.zIndex).toBeGreaterThanOrEqual(1000);
    expect(style.elevation).toBeGreaterThanOrEqual(1000);
    jest.restoreAllMocks();
  });
});
