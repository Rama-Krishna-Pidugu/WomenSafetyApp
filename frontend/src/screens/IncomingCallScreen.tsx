import React, { useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  Vibration,
  StatusBar,
  Modal,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  Phone,
  PhoneOff,
  Mic,
  MicOff,
  Volume2,
  Grid,
  User,
  X,
} from "lucide-react-native";
import { useNavigation } from "@react-navigation/native";
import { soundService } from "../services/soundService";
import { fakeCallService } from "../services/fakeCallService";
import { fakeCallLogger } from "../services/fakeCallLogger";
import { FakeCallConfig } from "../types/fakeCall";

interface IncomingCallScreenProps {
  routeParams?: {
    callerName?: string;
    phoneNumber?: string;
    ringtone?: string;
    sessionId?: string;
  };
  onEnd?: () => void;
}


const KEYPAD_KEYS = [
  ["1", "2", "3"],
  ["4", "5", "6"],
  ["7", "8", "9"],
  ["*", "0", "#"],
];

export function IncomingCallScreen({ routeParams, onEnd }: IncomingCallScreenProps) {
  let navigation: any = null;
  try {
    navigation = useNavigation();
  } catch {}

  const [callStatus, setCallStatus] = useState<"incoming" | "active">("incoming");
  const [durationSeconds, setDurationSeconds] = useState(0);
  const [isMuted, setIsMuted] = useState(false);
  const [isSpeakerOn, setIsSpeakerOn] = useState(false);
  const [showKeypad, setShowKeypad] = useState(false);
  const [dialedDigits, setDialedDigits] = useState("");
  const [config, setConfig] = useState<FakeCallConfig | null>(null);

  useEffect(() => {
    async function loadConfig() {
      const cfg = await fakeCallService.getConfig();
      setConfig({
        ...cfg,
        callerName: routeParams?.callerName || cfg.callerName || "Mom",
        phoneNumber: routeParams?.phoneNumber || cfg.phoneNumber || "+91 98765 43210",
        ringtone: routeParams?.ringtone || cfg.ringtone || "Marimba",
      });
    }
    loadConfig();
  }, [routeParams]);

  const activeCallerName = routeParams?.callerName || config?.callerName || "Mom";
  const activePhoneNumber = routeParams?.phoneNumber || config?.phoneNumber || "+91 98765 43210";
  const activeRingtone = routeParams?.ringtone || config?.ringtone || "Marimba";

  // Log incoming fake call displayed once on mount / parameter update
  useEffect(() => {
    if (routeParams?.sessionId) {
      fakeCallLogger.setSessionId(routeParams.sessionId);
    }
    fakeCallLogger.logIncomingDisplayed(activeCallerName, routeParams?.sessionId);
  }, [activeCallerName, routeParams?.sessionId]);

  // Ringtone and Vibration lifecycle during incoming state
  useEffect(() => {
    if (!config) return;

    if (callStatus === "incoming") {
      setDurationSeconds(0);

      // 1. Play Ringtone on loop
      soundService.playRingtone(activeRingtone);

      // 2. Start Vibration if enabled
      if (config.vibrate !== false) {
        Vibration.vibrate([1000, 1000], true);
      }

      return () => {
        soundService.stopRingtone();
        Vibration.cancel();
      };
    } else {
      soundService.stopRingtone();
      Vibration.cancel();
    }
  }, [config, callStatus, activeRingtone]);

  // Active call duration timer
  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | null = null;
    if (callStatus === "active") {
      interval = setInterval(() => {
        setDurationSeconds((sec) => sec + 1);
      }, 1000);
    }
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [callStatus]);

  // Guaranteed cleanup on unmount
  useEffect(() => {
    return () => {
      soundService.stopRingtone();
      soundService.stopVoice();
      Vibration.cancel();
    };
  }, []);

  const handleAcceptCall = async () => {
    console.log(`[IncomingCallScreen] User answered call. Stopping ringtone, starting voice for: "${activeCallerName}"`);
    fakeCallLogger.logAnswered(activeCallerName, routeParams?.sessionId);
    await soundService.stopRingtone();
    Vibration.cancel();
    setCallStatus("active");
    if (config?.autoPlayVoice !== false) {
      if (routeParams?.sessionId) {
        soundService.playVoice(activeCallerName, routeParams.sessionId);
      } else {
        soundService.playVoice(activeCallerName);
      }
    } else {

      console.log("[IncomingCallScreen] autoPlayVoice is disabled in settings; voice playback skipped.");
    }
  };

  const handleFinishCall = async () => {
    console.log("[IncomingCallScreen] User ended/declined call. Stopping ringtone and voice.");
    fakeCallLogger.logEnded(activeCallerName, routeParams?.sessionId, { durationSeconds });
    await soundService.stopRingtone();
    await soundService.stopVoice();
    Vibration.cancel();

    if (onEnd) {
      onEnd();
    } else if (navigation?.canGoBack?.() && navigation.canGoBack()) {
      navigation.goBack();
    }
  };


  const formatTimer = (totalSeconds: number) => {
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
  };

  const getCallerInitial = (name: string) => {
    return name.trim().charAt(0).toUpperCase() || "M";
  };

  return (
    <SafeAreaView style={styles.screen}>
      <StatusBar barStyle="light-content" backgroundColor="#0b0f19" />

      {/* 1. CALLER DETAILS HEADER */}
      <View style={styles.headerContainer}>
        <Text style={styles.callStateLabel}>
          {callStatus === "incoming" ? "Incoming call" : formatTimer(durationSeconds)}
        </Text>
        <Text style={styles.callerNameText} numberOfLines={1}>
          {activeCallerName}
        </Text>
        <Text style={styles.phoneNumberText}>
          Mobile • {activePhoneNumber}
        </Text>
      </View>

      {/* 2. REALISTIC CALLER AVATAR */}
      <View style={styles.avatarSection}>
        <View style={styles.avatarCircle}>
          <Text style={styles.avatarInitial}>{getCallerInitial(activeCallerName)}</Text>
        </View>
      </View>

      {/* 3. CALL CONTROLS */}
      {callStatus === "incoming" ? (
        <View style={styles.incomingControlsWrap}>
          <View style={styles.incomingBtnCol}>
            <Pressable
              onPress={handleFinishCall}
              style={[styles.actionRoundBtn, styles.declineBtn]}
              accessibilityLabel="Decline Call"
            >
              <PhoneOff size={30} color="#ffffff" />
            </Pressable>
            <Text style={styles.btnCaption}>Decline</Text>
          </View>

          <View style={styles.incomingBtnCol}>
            <Pressable
              onPress={handleAcceptCall}
              style={[styles.actionRoundBtn, styles.acceptBtn]}
              accessibilityLabel="Answer Call"
            >
              <Phone size={30} color="#ffffff" />
            </Pressable>
            <Text style={styles.btnCaption}>Answer</Text>
          </View>
        </View>
      ) : (
        /* ACTIVE CALL IN-CALL INTERFACE */
        <View style={styles.activeControlsWrap}>
          <View style={styles.inCallGridRow}>
            <Pressable
              onPress={() => setIsMuted(!isMuted)}
              style={[styles.toolBtn, isMuted && styles.toolBtnActive]}
              accessibilityLabel="Mute Microphone"
            >
              {isMuted ? <MicOff size={24} color="#ffffff" /> : <Mic size={24} color="#ffffff" />}
              <Text style={styles.toolBtnText}>Mute</Text>
            </Pressable>

            <Pressable
              onPress={() => setShowKeypad(true)}
              style={styles.toolBtn}
              accessibilityLabel="Open Keypad"
            >
              <Grid size={24} color="#ffffff" />
              <Text style={styles.toolBtnText}>Keypad</Text>
            </Pressable>

            <Pressable
              onPress={() => setIsSpeakerOn(!isSpeakerOn)}
              style={[styles.toolBtn, isSpeakerOn && styles.toolBtnActive]}
              accessibilityLabel="Toggle Speaker"
            >
              <Volume2 size={24} color="#ffffff" />
              <Text style={styles.toolBtnText}>Speaker</Text>
            </Pressable>
          </View>

          <View style={styles.endCallWrap}>
            <Pressable
              onPress={handleFinishCall}
              style={[styles.actionRoundBtn, styles.declineBtn, styles.endCallBtnBig]}
              accessibilityLabel="End Call"
            >
              <PhoneOff size={34} color="#ffffff" />
            </Pressable>
            <Text style={styles.btnCaption}>End Call</Text>
          </View>
        </View>
      )}

      {/* KEYPAD MODAL OVERLAY */}
      <Modal visible={showKeypad} transparent animationType="slide">
        <View style={styles.keypadModalContainer}>
          <SafeAreaView style={styles.keypadModalContent}>
            <View style={styles.keypadHeader}>
              <Text style={styles.dialedText}>{dialedDigits || " "}</Text>
              <Pressable
                onPress={() => setShowKeypad(false)}
                style={styles.closeKeypadBtn}
                accessibilityLabel="Close Keypad"
              >
                <X size={24} color="#ffffff" />
              </Pressable>
            </View>

            <View style={styles.keypadGrid}>
              {KEYPAD_KEYS.map((row, rIdx) => (
                <View key={rIdx} style={styles.keypadRow}>
                  {row.map((digit) => (
                    <Pressable
                      key={digit}
                      style={styles.keypadKey}
                      onPress={() => setDialedDigits((prev) => (prev + digit).slice(-16))}
                    >
                      <Text style={styles.keypadKeyText}>{digit}</Text>
                    </Pressable>
                  ))}
                </View>
              ))}
            </View>

            <Pressable style={styles.hideKeypadAction} onPress={() => setShowKeypad(false)}>
              <Text style={styles.hideKeypadText}>Hide Keypad</Text>
            </Pressable>
          </SafeAreaView>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: "#0b0f19",
    justifyContent: "space-between",
    paddingHorizontal: 28,
    paddingVertical: 20,
  },
  headerContainer: {
    alignItems: "center",
    marginTop: 24,
  },
  callStateLabel: {
    fontSize: 15,
    fontWeight: "500",
    color: "#94a3b8",
    marginBottom: 8,
    letterSpacing: 0.3,
  },
  callerNameText: {
    fontSize: 32,
    fontWeight: "700",
    color: "#ffffff",
    textAlign: "center",
  },
  phoneNumberText: {
    fontSize: 15,
    fontWeight: "400",
    color: "#94a3b8",
    marginTop: 6,
  },
  avatarSection: {
    alignItems: "center",
    justifyContent: "center",
    marginVertical: 40,
  },
  avatarCircle: {
    width: 124,
    height: 124,
    borderRadius: 62,
    backgroundColor: "#1e293b",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    borderColor: "#334155",
    elevation: 4,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
  },
  avatarInitial: {
    fontSize: 48,
    fontWeight: "600",
    color: "#f8fafc",
  },
  incomingControlsWrap: {
    flexDirection: "row",
    justifyContent: "space-around",
    alignItems: "center",
    paddingHorizontal: 16,
    marginBottom: 44,
  },
  incomingBtnCol: {
    alignItems: "center",
    gap: 10,
  },
  actionRoundBtn: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: "center",
    justifyContent: "center",
    elevation: 6,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.4,
    shadowRadius: 6,
  },
  acceptBtn: {
    backgroundColor: "#16a34a",
  },
  declineBtn: {
    backgroundColor: "#dc2626",
  },
  endCallBtnBig: {
    width: 76,
    height: 76,
    borderRadius: 38,
  },
  btnCaption: {
    fontSize: 13,
    fontWeight: "500",
    color: "#94a3b8",
  },
  activeControlsWrap: {
    alignItems: "center",
    gap: 36,
    marginBottom: 36,
  },
  inCallGridRow: {
    flexDirection: "row",
    justifyContent: "space-around",
    width: "100%",
  },
  toolBtn: {
    width: 68,
    height: 68,
    borderRadius: 34,
    backgroundColor: "#1e293b",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  toolBtnActive: {
    backgroundColor: "#3b82f6",
  },
  toolBtnText: {
    fontSize: 11,
    color: "#cbd5e1",
    fontWeight: "500",
  },
  endCallWrap: {
    alignItems: "center",
    gap: 8,
  },
  keypadModalContainer: {
    flex: 1,
    backgroundColor: "rgba(11, 15, 25, 0.96)",
  },
  keypadModalContent: {
    flex: 1,
    justifyContent: "space-between",
    paddingHorizontal: 32,
    paddingVertical: 24,
  },
  keypadHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 20,
    minHeight: 48,
  },
  dialedText: {
    fontSize: 28,
    fontWeight: "600",
    color: "#ffffff",
    letterSpacing: 2,
    flex: 1,
  },
  closeKeypadBtn: {
    padding: 8,
  },
  keypadGrid: {
    gap: 16,
    marginVertical: 24,
  },
  keypadRow: {
    flexDirection: "row",
    justifyContent: "space-around",
  },
  keypadKey: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: "#1e293b",
    alignItems: "center",
    justifyContent: "center",
  },
  keypadKeyText: {
    fontSize: 26,
    fontWeight: "600",
    color: "#ffffff",
  },
  hideKeypadAction: {
    alignItems: "center",
    paddingVertical: 14,
  },
  hideKeypadText: {
    fontSize: 15,
    fontWeight: "600",
    color: "#94a3b8",
  },
});
