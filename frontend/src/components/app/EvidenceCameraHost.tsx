/**
 * EvidenceCameraHost
 *
 * A tiny, near-invisible, non-interactive CameraView that the SOS evidence pipeline drives through
 * photoEvidenceService (takePicture / recordVideo / stopRecording, front or rear camera).
 * Mount ONCE near the app root (inside the navigator container):
 *
 *     <EvidenceCameraHost />
 *
 * It renders nothing until camera evidence is requested and releases the camera afterwards, so the
 * hardware is only held during an SOS capture. If it is not mounted, the SOS flow logs an
 * EVIDENCE_UPLOAD_FAILED event instead of blocking.
 */
import React, { useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { CameraView } from "expo-camera";
import {
  registerEvidenceCamera,
  type CameraFacing,
  type EvidenceCameraController,
} from "../../services/photoEvidenceService";

type Mode = "picture" | "video";
type Cfg = { facing: CameraFacing; mode: Mode; epoch: number } | null;
const READY_TIMEOUT_MS = 8000;

export function EvidenceCameraHost() {
  const camRef = useRef<CameraView>(null);
  const [cfg, setCfg] = useState<Cfg>(null);
  const readyWaiters = useRef<Array<() => void>>([]);
  const cfgRef = useRef<Cfg>(null);
  const busy = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    const update = (next: Cfg) => {
      cfgRef.current = next;
      setCfg(next);
    };

    const waitReady = () =>
      new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), READY_TIMEOUT_MS);
        readyWaiters.current.push(() => {
          clearTimeout(t);
          resolve(true);
        });
      });

    const configure = async (facing: CameraFacing, mode: Mode): Promise<boolean> => {
      const cur = cfgRef.current;
      if (cur && cur.facing === facing && cur.mode === mode && camRef.current) return true;
      const ready = waitReady();
      update({ facing, mode, epoch: (cur?.epoch ?? 0) + 1 });
      return ready;
    };

    // Serialise camera operations (one hardware camera).
    const serial = <T,>(fn: () => Promise<T>): Promise<T> => {
      const run = busy.current.then(fn, fn);
      busy.current = run.catch(() => undefined);
      return run;
    };

    const ctrl: EvidenceCameraController = {
      takePicture: (facing) =>
        serial(async () => {
          if (!(await configure(facing, "picture"))) return null;
          const pic = await camRef.current?.takePictureAsync({ quality: 0.7, skipProcessing: true, shutterSound: false });
          return pic?.uri ? { uri: pic.uri } : null;
        }),
      recordVideo: (facing, maxDurationSec) =>
        serial(async () => {
          if (!(await configure(facing, "video"))) return null;
          const vid = await camRef.current?.recordAsync({ maxDuration: maxDurationSec });
          return vid?.uri ? { uri: vid.uri } : null;
        }),
      stopRecording: () => {
        try {
          camRef.current?.stopRecording();
        } catch {
          /* not recording */
        }
      },
      release: () => {
        void serial(async () => update(null));
      },
    };
    registerEvidenceCamera(ctrl);
    return () => {
      registerEvidenceCamera(null);
      cfgRef.current = null;
    };
  }, []);

  if (!cfg) return null;
  return (
    <View pointerEvents="none" style={styles.host} accessible={false} importantForAccessibility="no-hide-descendants">
      <CameraView
        key={`${cfg.facing}-${cfg.mode}-${cfg.epoch}`}
        ref={camRef}
        style={styles.camera}
        facing={cfg.facing}
        mode={cfg.mode}
        // Muted: the microphone is owned by the audio-evidence recorder during SOS.
        mute
        onCameraReady={() => {
          const waiters = readyWaiters.current;
          readyWaiters.current = [];
          waiters.forEach((w) => w());
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  host: { position: "absolute", left: 0, bottom: 0, width: 2, height: 2, opacity: 0.02, overflow: "hidden" },
  camera: { width: 2, height: 2 },
});

export default EvidenceCameraHost;
