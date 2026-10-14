
import React, { useEffect, useRef, useState } from "react";

import { FaceCamera, type FaceScanStatus } from "./FaceCamera";
import { faceRepository } from "./faceRepository";
import { saveAndQueueIntruderFace } from "./intruderCapture";
import { logger } from "../../utils/logger";

/** Short pause on the green tick before moving on, so the result is actually seen. */
const SUCCESS_HOLD_MS = 900;

/** Plain-language coaching from the match score, so a rejection says what to change. */
function coachingFor(similarity?: number, threshold?: number): string | undefined {
  if (typeof similarity !== "number") return undefined;
  const pct = Math.round(Math.max(0, similarity) * 100);
  const need = typeof threshold === "number" ? ` (match ${pct}%, needs ${Math.round(threshold * 100)}%)` : ` (match ${pct}%)`;
  if (similarity < 0.3) {
    return `Poor capture${need}. Face the camera straight on, in even light with nothing behind you glaring, and fill the oval.`;
  }
  return `Close${need}. Hold still, look straight at the camera and try again.`;
}

export function FaceVerificationScreen({
  onVerified,
  onFailed,
  requireSelf = false,
  purpose = "general",
  incidentId,
  title = "Verify it's you",
}: {
  onVerified?: (
    match?: { id: string; name: string; relationship: string } | null,
  ) => void;
  /** Called when the user closes the screen without verifying. */
  onFailed?: () => void;
  /**
   * Retained for compatibility with existing callers.
   * SOS stopping does not require the matched relationship to be "Self".
   */
  requireSelf?: boolean;
  /**
   * "sos_stop": asks the server to verify an enrolled trusted face.
   * A failed verification keeps the SOS running.
   */
  purpose?: "sos_stop" | "general";
  /** Incident to attach intruder evidence to; defaults to the active SOS incident. */
  incidentId?: string | null;
  title?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<FaceScanStatus>("idle");
  const [message, setMessage] = useState<string | undefined>();
  const [detail, setDetail] = useState<string | undefined>();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const fail = (heading: string, why: string) => {
    setStatus("error");
    setMessage(heading);
    setDetail(why);
  };

  const verify = async (imageUri: string) => {
    if (busy) return;

    setBusy(true);
    setStatus("idle");
    setMessage(undefined);
    setDetail(undefined);

    try {
      const result = await faceRepository.verifyFace(imageUri, purpose);

      // Do not impose a client-side "Self" relationship restriction.
      // Accept any enrolled face that the backend verifies successfully.
      if (result.verified) {
        setStatus("success");
        setMessage(
          result.match?.name
            ? `Verified · ${result.match.name}`
            : "Verified",
        );

        timer.current = setTimeout(() => {
          onVerified?.(result.match ?? null);
        }, SUCCESS_HOLD_MS);

        return;
      }

      if (purpose === "sos_stop") {
        // A rejected face does not stop the SOS.
        // Preserve the existing optional evidence-capture behavior.
        if (result.mismatch_capture_requested) {
          void saveAndQueueIntruderFace(imageUri, incidentId);
        }

        fail(
          "Face not recognised",
          [
            result.message ?? "This face does not match an enrolled trusted person. The SOS is still active.",
            coachingFor(result.similarity, result.threshold),
          ]
            .filter(Boolean)
            .join(" "),
        );
        return;
      }

      fail(
        "Face not recognised",
        [
          result.message ?? "This face doesn't match a registered person. Try again.",
          coachingFor(result.similarity, result.threshold),
        ]
          .filter(Boolean)
          .join(" "),
      );
    } catch (error: any) {
      logger.error("[FaceVerification]", error);

      const text = error?.message;

      if (text === "No face detected in the uploaded image.") {
        fail(
          "No face found",
          "Position your face clearly in front of the camera and try again.",
        );
      } else {
        fail(
          "Couldn't verify",
          text || "Unable to verify the face. Please try again.",
        );
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <FaceCamera
      onCapture={verify}
      busy={busy}
      status={status}
      title={title}
      message={message}
      detail={detail}
      onClose={onFailed}
    />
  );
}
