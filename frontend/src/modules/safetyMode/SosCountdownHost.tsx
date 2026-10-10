/**
 * SosCountdownHost — renders the shared SOS countdown overlay for requests made through
 * sosCountdownStore (voice distress, journey escalation). Mount once, inside the navigator.
 */

import { useEffect, useState } from 'react';
import { SosCountdownOverlay } from '../../components/app/SosCountdownOverlay';
import type { SOSTriggerSource } from '../../services/sosOrchestratorService';
import {
  SosCountdownState,
  getSosCountdownState,
  subscribeSosCountdown,
  registerSosFireHandler,
  cancelSosCountdown,
  fireSosCountdown,
} from './sosCountdownStore';

export function SosCountdownHost({ onFire }: { onFire: (source: SOSTriggerSource) => boolean | void }) {
  const [s, setS] = useState<SosCountdownState>(getSosCountdownState());

  useEffect(() => {
    registerSosFireHandler(onFire);
    return () => registerSosFireHandler(null);
  }, [onFire]);

  useEffect(() => subscribeSosCountdown(setS), []);

  return (
    <SosCountdownOverlay
      visible={s.visible}
      triggerSource={s.source}
      durationSecs={s.durationSecs}
      onFire={() => void fireSosCountdown()}
      onCancel={cancelSosCountdown}
    />
  );
}
