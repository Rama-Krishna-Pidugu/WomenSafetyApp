import AsyncStorage from "@react-native-async-storage/async-storage";
import { PERMISSIONS, requestNativePermission } from "../screens/PermissionScreens";
import { faceRepository } from "../modules/face/faceRepository";

// Bumped from the old walkthrough key so everyone gets the direct prompts once; already-granted
// permissions return immediately without showing a dialog.
const PERMISSIONS_DONE_KEY = "aegis_permissions_direct_v3";
const FACE_PROMPT_DONE_KEY = "aegis_face_prompt_v1";

let running = false;

async function flag(key: string): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(key)) === "1";
  } catch {
    return true; // storage unavailable: never loop the user through prompts
  }
}

function setFlag(key: string): void {
  void AsyncStorage.setItem(key, "1").catch(() => undefined);
}

/**
 * Runs once after the first successful sign-in, from Home: asks for each permission with the plain
 * system dialog (no explainer screens), then reports whether the user should be sent to register a face.
 * Never throws; a denied permission never blocks the rest.
 */
export async function runFirstRunSetup(): Promise<{ promptFaceRegistration: boolean }> {
  if (running) return { promptFaceRegistration: false };
  running = true;
  try {
    if (!(await flag(PERMISSIONS_DONE_KEY))) {
      for (const spec of PERMISSIONS) {
        try {
          await requestNativePermission(spec.key);
        } catch {
          /* denied or unavailable: continue with the next one */
        }
      }
      setFlag(PERMISSIONS_DONE_KEY);
    }

    if (await flag(FACE_PROMPT_DONE_KEY)) return { promptFaceRegistration: false };
    let hasFace = false;
    try {
      hasFace = ((await faceRepository.getTrustedFaces())?.faces?.length ?? 0) > 0;
    } catch {
      return { promptFaceRegistration: false }; // offline: ask again next start
    }
    setFlag(FACE_PROMPT_DONE_KEY);
    return { promptFaceRegistration: !hasFace };
  } finally {
    running = false;
  }
}
