/**
 * galleryService.ts
 *
 * Best-effort copy of finished evidence (photos / videos) into the device gallery, album
 * "Aegis Evidence", using expo-media-library.
 *
 * expo-media-library is loaded lazily inside try/catch (Metro treats that as an optional
 * dependency), so the app still builds and runs if the native module is not installed - the
 * copy is then simply skipped. This must NEVER throw into, or delay, the SOS flow.
 */

export const GALLERY_ALBUM_NAME = "Aegis Evidence";

let mediaLibrary: any | undefined;
let warned = false;

function loadMediaLibrary(): any | null {
  if (mediaLibrary !== undefined) return mediaLibrary;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mediaLibrary = require("expo-media-library");
  } catch {
    mediaLibrary = null;
  }
  return mediaLibrary;
}

/** Test hook. */
export function _resetGalleryServiceForTests(): void {
  mediaLibrary = undefined;
  warned = false;
}

/** Requests gallery write access (used by the permission walkthrough). Never throws. */
export async function requestGalleryPermission(): Promise<boolean> {
  try {
    const ml = loadMediaLibrary();
    if (!ml?.requestPermissionsAsync) return false;
    const res = await ml.requestPermissionsAsync(true); // writeOnly
    return !!res?.granted;
  } catch {
    return false;
  }
}

/** Saves a local file into the "Aegis Evidence" album. Resolves false (never throws) on any failure. */
export async function saveToGallery(uri: string): Promise<boolean> {
  try {
    const ml = loadMediaLibrary();
    if (!ml?.createAssetAsync) {
      if (!warned) {
        warned = true;
        console.warn("[Gallery] expo-media-library is not installed; skipping gallery copy");
      }
      return false;
    }
    let granted = false;
    try {
      const cur = await ml.getPermissionsAsync?.(true);
      granted = !!cur?.granted;
    } catch {
      /* fall through to request */
    }
    if (!granted) {
      const res = await ml.requestPermissionsAsync?.(true);
      granted = !!res?.granted;
    }
    if (!granted) return false;

    const asset = await ml.createAssetAsync(uri);
    try {
      const album = await ml.getAlbumAsync(GALLERY_ALBUM_NAME);
      if (album) await ml.addAssetsToAlbumAsync([asset], album, false);
      else await ml.createAlbumAsync(GALLERY_ALBUM_NAME, asset, false);
    } catch (err) {
      console.warn("[Gallery] saved to gallery but could not add to album:", err);
    }
    return true;
  } catch (err) {
    console.warn("[Gallery] could not save evidence to gallery:", err);
    return false;
  }
}
