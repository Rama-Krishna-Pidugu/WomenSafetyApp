
import { useEffect } from "react";

interface Props {
  onEnrolled: () => void;
}

/**
 * Owner enrollment is no longer compulsory.
 * Continue directly to Home without registering a "Self" face.
 *
 * FaceCamera remains available through the normal trusted-face
 * registration flow in FaceRegistrationScreen.
 */
export function FaceEnrollmentScreen({ onEnrolled }: Props) {
  useEffect(() => {
    onEnrolled();
  }, [onEnrolled]);

  return null;
}
