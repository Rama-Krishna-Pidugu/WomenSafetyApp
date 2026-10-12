import React, { useEffect, useRef, useState } from "react";

import { FaceCamera, type FaceScanStatus } from "./FaceCamera";
import { faceRepository } from "./faceRepository";
import { saveAndQueueIntruderFace } from "./intruderCapture";
import { logger } from '../../utils/logger';

/** Short pause on the green tick before moving on, so the result is actually seen. */
const SUCCESS_HOLD_MS = 900;

export function FaceVerificationScreen({
  onVerified,
  onFailed,
  requireSelf = false,
  purpose = "general",
  incidentId,
  title = "Verify it's you",
}: {
  onVerified?: (match?: { id: string; name: string; relationship: string } | null) => void;
  /** Called when the user closes the screen without verifying. */
  onFailed?: () => void;
  /** Only the account owner's own ("Self") face passes; trusted people are rejected. */
  requireSelf?: boolean;
  /**
   * "sos_stop": the server matches ONLY the owner's own face (never trusted people) at a stricter threshold.
   * Any failure keeps the SOS running (fail closed); a rejected face is saved and queued as 'intruder_face' evidence.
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

      const mustBeSelf = requireSelf || purpose === "sos_stop";

      if (result.verified && mustBeSelf && (result.match?.relationship ?? "").trim().toLowerCase() !== "self") {
        fail("Only you can do this", "This action needs your own face. A trusted person's face isn't accepted here.");
        return;
      }

      if (result.verified) {
        setStatus("success");
        setMessage(result.match?.name ? `Verified · ${result.match.name}` : "Verified");
        timer.current = setTimeout(() => onVerified?.(result.match ?? null), SUCCESS_HOLD_MS);
        return;
      }

      if (purpose === "sos_stop") {
        // Rejected: the SOS keeps running. Keep the photo as evidence of whoever tried to stop it.
        if (result.mismatch_capture_requested) void saveAndQueueIntruderFace(imageUri, incidentId);
        fail(
          "Not the account owner",
          result.message ?? "Only the account owner's face can stop this SOS. The SOS is still active.",
        );
        return;
      }

      fail("Face not recognised", result.message ?? "This face doesn't match a registered person. Try again.");
    } catch (error: any) {
      logger.error("[FaceVerification]", error);
      const text = error?.message;
      if (text === "No face detected in the uploaded image.") {
        fail("No face found", "Position your face clearly in front of the camera and try again.");
      } else {
        fail("Couldn't verify", text || "Unable to verify the face. Please try again.");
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
