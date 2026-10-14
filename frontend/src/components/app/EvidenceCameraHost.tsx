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
type Cfg = { facing: CameraFacing; mode: Mode; epoch: number; mute: boolean } | null;
const READY_TIMEOUT_MS = 8000;

export function EvidenceCameraHost() {
  const camRef = useRef<CameraView>(null);
  const [cfg, setCfg] = useState<Cfg>(null);
  const readyWaiters = useRef<Array<() => void>>([]);
  const cfgRef = useRef<Cfg>(null);
  const busy = useRef<Promise<unknown>>(Promise.resolve());
  // True only while camRef.recordAsync() is in flight.
  const recording = useRef(false);
  // recordVideo() calls queued or running; a stop that arrives before recording actually starts
  // is remembered (stopEarly) so it cannot be lost, which used to leave the camera held for 60 s.
  const pendingVideo = useRef(0);
  const stopEarly = useRef(false);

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

    const configure = async (facing: CameraFacing, mode: Mode, mute = true): Promise<boolean> => {
      const cur = cfgRef.current;
      if (cur && cur.facing === facing && cur.mode === mode && cur.mute === mute && camRef.current) return true;
      const ready = waitReady();
      update({ facing, mode, mute, epoch: (cur?.epoch ?? 0) + 1 });
      return ready;
    };

    // Serialise camera operations (one hardware camera).
    const serial = <T,>(fn: () => Promise<T>): Promise<T> => {
      const run = busy.current.then(fn, fn);
      busy.current = run.catch(() => undefined);
      return run;
    };

    const ctrl: EvidenceCameraController = {
      takePicture: (facing, opts) => {
        if (opts?.whileRecording) {
          // Grab a still from the live recording view WITHOUT reconfiguring (that would kill the
          // video). Not supported on every device: null tells the caller to fall back.
          return (async () => {
            const cur = cfgRef.current;
            if (!recording.current || !cur || cur.facing !== facing || !camRef.current) return null;
            try {
              const pic = await camRef.current.takePictureAsync({ quality: 0.7, skipProcessing: true, shutterSound: false });
              return pic?.uri ? { uri: pic.uri } : null;
            } catch {
              return null;
            }
          })();
        }
        return serial(async () => {
          if (!(await configure(facing, "picture"))) return null;
          const pic = await camRef.current?.takePictureAsync({ quality: 0.7, skipProcessing: true, shutterSound: false });
          return pic?.uri ? { uri: pic.uri } : null;
        });
      },
      recordVideo: (facing, maxDurationSec, opts) => {
        pendingVideo.current += 1;
        return serial(async () => {
          try {
            if (stopEarly.current) return null;
            // mute comes from the session: true while the microphone recorder owns the mic, false if it failed.
            if (!(await configure(facing, "video", opts?.mute ?? false))) return null;
            if (stopEarly.current) return null;
            recording.current = true;
            try {
              const vid = await camRef.current?.recordAsync({ maxDuration: maxDurationSec });
              return vid?.uri ? { uri: vid.uri } : null;
            } finally {
              recording.current = false;
            }
          } finally {
            pendingVideo.current -= 1;
            if (pendingVideo.current <= 0) {
              pendingVideo.current = 0;
              stopEarly.current = false;
            }
          }
        });
      },
      stopRecording: () => {
        if (!recording.current) {
          if (pendingVideo.current > 0) stopEarly.current = true;
          return;
        }
        try {
          camRef.current?.stopRecording();
        } catch {
          /* not recording */
        }
      },
      release: () => {
        stopEarly.current = false;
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
        key={`${cfg.facing}-${cfg.mode}-${cfg.mute}-${cfg.epoch}`}
        ref={camRef}
        style={styles.camera}
        facing={cfg.facing}
        mode={cfg.mode}
        // Muted whenever the dedicated microphone recorder runs (single mic consumer); stills are always muted.
        mute={cfg.mute}
        // Evidence, not cinema: ~1 Mbps (about 7 MB/min) instead of ~48 MB/min keeps uploads viable on mobile data.
        videoQuality="480p"
        videoBitrate={1_000_000}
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
