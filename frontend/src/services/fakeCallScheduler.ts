/**
 * Module 8: JS fallback for scheduling a fake call when the native FakeCallModule is missing
 * (iOS, Expo Go, web builds). It posts a local notification that looks like an incoming call;
 * tapping it opens aegis://fakecall, which shows the in-app call screen.
 */
import * as Notifications from "expo-notifications";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { logger } from "../utils/logger";

export const FAKE_CALL_DEEP_LINK = "aegis://fakecall";
const STORAGE_KEY_ID = "@fake_call_notification_id";
const CHANNEL_ID = "fake_call_js";

export async function scheduleJsFakeCall(delaySeconds: number, callerName: string): Promise<boolean> {
  try {
    await cancelJsFakeCall();
    try {
      await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
        name: "Fake Call",
        importance: Notifications.AndroidImportance.MAX,
      });
    } catch {
      // Channels exist on Android only.
    }
    const content = {
      title: callerName,
      body: "Incoming call",
      data: { fakeCall: true, url: FAKE_CALL_DEEP_LINK },
      sound: true,
    };
    const id = await Notifications.scheduleNotificationAsync({
      content,
      trigger:
        delaySeconds > 0
          ? {
              type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
              seconds: delaySeconds,
              channelId: CHANNEL_ID,
            }
          : null,
    });
    await AsyncStorage.setItem(STORAGE_KEY_ID, id);
    return true;
  } catch (err) {
    logger.error("[FakeCallScheduler] Could not schedule notification fallback", err);
    return false;
  }
}

export async function cancelJsFakeCall(): Promise<void> {
  try {
    const id = await AsyncStorage.getItem(STORAGE_KEY_ID);
    if (id) {
      await Notifications.cancelScheduledNotificationAsync(id);
      await AsyncStorage.removeItem(STORAGE_KEY_ID);
    }
  } catch (err) {
    logger.warn("[FakeCallScheduler] Cancel failed", err);
  }
}

/** Calls onOpen when the user taps a fake-call notification. Returns an unsubscribe function. */
export function listenForFakeCallTaps(onOpen: () => void): () => void {
  try {
    const sub = Notifications.addNotificationResponseReceivedListener((response) => {
      const data = response?.notification?.request?.content?.data as { fakeCall?: boolean } | undefined;
      if (data?.fakeCall) onOpen();
    });
    return () => sub.remove();
  } catch {
    return () => undefined;
  }
}
