import * as FileSystem from "expo-file-system/legacy";

import { enqueueEvidenceUpload, hashFile } from "../../services/evidenceUploadService";
import { getActiveIncidentId } from "../../services/sosOrchestratorService";
import { logger } from "../../utils/logger";

/**
 * A face that failed to stop an SOS: keep the probe photo in the app's document directory (not the
 * cache, which the OS may clear) and queue it as 'intruder_face' evidence for the active incident.
 * Best effort and never throws - the SOS must keep running whatever happens here.
 */
export async function saveAndQueueIntruderFace(probeUri: string, incidentId?: string | null): Promise<boolean> {
  try {
    const id = incidentId ?? getActiveIncidentId();
    if (!id) {
      logger.warn("[IntruderCapture] no active incident; probe photo not queued");
      return false;
    }
    const fileName = `intruder-face-${Date.now()}.jpg`;
    const dest = `${FileSystem.documentDirectory ?? ""}${fileName}`;
    await FileSystem.copyAsync({ from: probeUri, to: dest });
    const { sizeBytes, sha256 } = await hashFile(dest);
    await enqueueEvidenceUpload({
      incidentId: id,
      kind: "intruder_face",
      uri: dest,
      fileName,
      contentType: "image/jpeg",
      sizeBytes,
      sha256,
    });
    return true;
  } catch (error) {
    logger.error("[IntruderCapture]", error);
    return false;
  }
}
