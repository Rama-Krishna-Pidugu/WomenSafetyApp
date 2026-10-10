import React, { useEffect, useState } from "react";
import { Alert, BackHandler, ScrollView, StyleSheet, Text, View } from "react-native";
import { ScanFace } from "lucide-react-native";

import { useCameraPermissions } from "expo-camera";

import { colors } from "../../theme/tokens";
import { AppButton } from "../../components/ds/AppButton";

import { FaceCamera } from "./FaceCamera";
import { FacePrivacyNotice } from "./FacePrivacyNotice";
import { faceRepository } from "./faceRepository";
import { logger } from '../../utils/logger';

interface Props {
  onEnrolled: () => void;
}

/**
 * Compulsory first-run step: the user registers their own face so that an
 * active SOS can only be switched off by them. There is deliberately no skip
 * or back action.
 */
export function FaceEnrollmentScreen({ onEnrolled }: Props) {
  const [cameraOpen, setCameraOpen] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  const [requestingPermission, setRequestingPermission] = useState(false);

  // Compulsory step: swallow the Android hardware back button.
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => true);
    return () => sub.remove();
  }, []);

  const handleStartEnrollment = async () => {
    if (permission?.granted) {
      setCameraOpen(true);
      return;
    }

    try {
      setRequestingPermission(true);
      const res = await requestPermission();
      if (res?.granted) {
        setCameraOpen(true);
      } else {
        Alert.alert(
          "Camera Permission Required",
          "Camera access is required to take your photo and register your face for SOS verification. Please allow camera access.",
        );
      }
    } catch (err) {
      logger.error("[FaceEnrollment] Failed to request camera permission:", err);
    } finally {
      setRequestingPermission(false);
    }
  };

  const enroll = async (uri: string) => {
    try {
      await faceRepository.registerFace(uri, "Me", "Self");
      onEnrolled();
    } catch (error: any) {
      logger.error("[FaceEnrollment] Registration failed:", error);
      Alert.alert(
        "Couldn't register your face",
        error?.detail ||
          error?.message ||
          "Please make sure your face is well-lit and centered, then try again.",
      );
    }
  };

  if (cameraOpen) {
    return <FaceCamera onCapture={enroll} />;
  }

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
    >
      <View style={styles.icon}>
        <ScanFace size={40} color={colors.primary} strokeWidth={1.8} />
      </View>

      <Text style={styles.title}>Register your face</Text>
      <Text style={styles.subtitle}>
        This step is required. It makes sure only you can switch off an SOS — not an attacker
        who grabs your phone.
      </Text>

      <FacePrivacyNotice />

      <AppButton
        onPress={handleStartEnrollment}
        loading={requestingPermission}
        style={styles.cta}
      >
        I understand — register my face
      </AppButton>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  content: { padding: 24, paddingTop: 72, paddingBottom: 40, gap: 16 },
  icon: {
    width: 80,
    height: 80,
    borderRadius: 40,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: `${colors.primary}15`,
    alignSelf: "center",
  },
  title: {
    color: colors.foreground,
    fontSize: 26,
    fontWeight: "800",
    textAlign: "center",
  },
  subtitle: {
    color: colors.mutedForeground,
    fontSize: 15,
    lineHeight: 22,
    textAlign: "center",
  },
  cta: { marginTop: 8 },
});
