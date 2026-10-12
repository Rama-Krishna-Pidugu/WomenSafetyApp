import { FakeCallScreen } from "../screens/FakeCallScreen";
import { IncomingCallScreen } from "../screens/IncomingCallScreen";
import { RiskMapScreen } from "../modules/risk/RiskMapScreen";
import { listenForFakeCallTaps } from "../services/fakeCallScheduler";
import { useEffect, useRef, useState } from "react";
import { Alert, Platform } from "react-native";
import { NavigationContainer, useNavigationContainerRef } from "@react-navigation/native";
import * as Sentry from "@sentry/react-native";
import { sentryNavIntegration } from "../utils/sentryNavigation";
import * as Linking from "expo-linking";
import { createNativeStackNavigator, type NativeStackScreenProps } from "@react-navigation/native-stack";

import AsyncStorage from "@react-native-async-storage/async-storage";
import { SplashScreen } from "../screens/SplashScreen";
import { useShakeDetector } from "../hooks/useShakeDetector";
import { WelcomeScreen } from "../screens/WelcomeScreen";
import { PhoneScreen } from "../screens/PhoneScreen";
import { OtpScreen } from "../screens/OtpScreen";
import { LoginScreen } from "../screens/LoginScreen";
import { OnboardingScreen, ONBOARDING_STEPS } from "../screens/OnboardingScreen";
import {
  SetupNameScreen,
  SetupBloodScreen,
  SetupDobScreen,
  SetupContactsScreen,
  SetupMedicalScreen,
  SetupCompleteScreen,
} from "../screens/SetupScreens";
import { PermissionScreen, PERMISSIONS } from "../screens/PermissionScreens";
import { HomeScreen } from "../screens/HomeScreen";
import { SafetyScreen } from "../screens/SafetyScreen";
import { SafetyModeScreen } from "../screens/SafetyModeScreens";
import { HistoryScreen, IncidentDetailScreen } from "../screens/HistoryScreens";
import { ProfileScreen, SettingsScreen, DataPrivacyScreen, ManageContactsScreen } from "../screens/ProfileScreens";
import { EvidenceCameraHost } from "../components/app/EvidenceCameraHost";
import {
  pauseEvidenceCameraForVerification,
  resumeEvidenceCameraAfterVerification,
} from "../services/photoEvidenceService";
import { SosCountdownHost } from "../modules/safetyMode/SosCountdownHost";
import { requestSosCountdown } from "../modules/safetyMode/sosCountdownStore";
import { getActiveIncidentId, resumeActiveSOS, type SOSTriggerSource } from "../services/sosOrchestratorService";
import { startIncidentSyncService } from "../services/incidentSyncService";
import { startLiveLocationSharing, getActiveSharingSessionId } from "../services/liveLocationSharing";
import { generateTrackingSessionId } from "../services/trackingLinkService";
import * as Notifications from "expo-notifications";
import { SafetyCircleScreen } from "../screens/SafetyCircleScreen";
import { SosScreen, type SosState } from "../screens/SosScreen";
import { SafeRouteScreen } from "../screens/SafeRouteScreen";
import { FamilyLiveTrackingScreen } from "../screens/FamilyLiveTrackingScreen";
import { NearbyHelpScreen } from "../screens/NearbyHelpScreen";
import { AssistantScreen } from "../screens/AssistantScreen";
import { ReportScreen } from "../screens/ReportScreen";
import { CommunityReportsScreen } from "../screens/CommunityReportsScreen";
import { NotificationsScreen } from "../screens/NotificationsScreen";
import { HomeStubScreen } from "../screens/HomeStubScreen";
import { WearableScreen } from "../screens/WearableScreen";
import { IncidentsScreen } from "../screens/IncidentsScreen";
import { NewIncidentScreen } from "../screens/NewIncidentScreen";
import { UploadEvidenceScreen } from "../screens/UploadEvidenceScreen";
import { EvidenceDetailScreen } from "../screens/EvidenceDetailScreen";
import { AdminAuthScreen } from "../screens/AdminAuthScreen";
import { AdminDashboardScreen } from "../screens/AdminDashboardScreen";
import { AdminUsersScreen } from "../screens/AdminUsersScreen";
import { AdminIncidentsScreen } from "../screens/AdminIncidentsScreen";
import { VoiceTriggerConfigScreen, VoiceTrainingScreen } from "../modules/voice";
import { loadAdminSession, adminLogout } from "../data/adminAuth";
import { type TabKey } from "../components/app/BottomNav";
import { saveProfile, clearCurrentProfile, getMyProfile, formatMedicalNotes } from "../services/profileService";
import { contactStorageService } from "../services/contactStorageService";
import { startEvidenceUploadService } from "../services/evidenceUploadService";
import { API_BASE_URL } from "../api/config";
import { auth, getPasswordSessionToken, getAuthHeader, setPhoneConfirmation, getPhoneConfirmation } from "../services/firebaseConfig";
import { addEmergencyActionListener } from "../modules/EmergencyModule";
import { ActivityLogScreen } from "../modules/privacy/ActivityLogScreen";
import { RecordingsScreen } from "../modules/privacy/RecordingsScreen";
import { SafetyPhotoNotice } from "../modules/privacy/SafetyPhotoNotice";
import { setVerifiedAction, runVerifiedAction, cancelVerifiedAction } from "../modules/privacy/verifiedAction";
import { FaceVerificationScreen, FaceRegistrationScreen, FaceEnrollmentScreen } from "../modules/face";
import { faceRepository } from "../modules/face/faceRepository";
import { IncidentTimelineScreen, type IncidentTimelineParams } from "../modules/timeline";

export type RootStackParamList = {
  Splash: undefined;
  Onboarding: undefined;
  Welcome: undefined;
  Phone: undefined;
  Otp: { phone: string } | undefined;
  Login: undefined;
  Setup: undefined;
  Permissions: undefined;
  Home: undefined;
  FakeCall: undefined;
  IncomingCall: { callerName?: string; phoneNumber?: string; ringtone?: string; sessionId?: string } | undefined;
  Safety: undefined;
  SafetyMode: undefined;
  History: undefined;
  Profile: undefined;
  Sos: { state?: SosState; triggerSource?: SOSTriggerSource } | undefined;
  SafeRoute: undefined;
  NearbyHelp: undefined;
  Assistant: undefined;
  Report: undefined;
  CommunityReports: undefined;
  Notifications: undefined;
  Settings: undefined;
  DataPrivacy: undefined;
  ActivityLog: undefined;
  MyRecordings: undefined;
  IncidentTimeline: IncidentTimelineParams;
  PrivacyFaceGate: undefined;
  ManageContacts: undefined;
  SafetyCircle: undefined;
  NewIncident: undefined;
  IncidentDetail: { incidentId?: string; id?: string } | undefined;
  UploadEvidence: { incidentId?: string } | undefined;
  EvidenceDetail: { id?: string } | undefined;
  HomeStub: undefined;
  Wearable: undefined;
  AdminDashboard: undefined;
  AdminUsers: undefined;
  AdminIncidents: undefined;
  FaceVerification: undefined;
  FaceRegistration: undefined;
  FaceEnrollment: undefined;
  VoiceTriggerConfig: undefined;
  VoiceTraining: undefined;
  FamilyLiveTracking: {
    sessionId?: string;
    destinationName?: string;
    destinationLat?: number;
    destinationLng?: number;
    role?: "viewer" | "sender";
  } | undefined;
  RiskZone: { lat?: number; lng?: number } | undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();
type P<T extends keyof RootStackParamList> = NativeStackScreenProps<RootStackParamList, T>;

// Set once the permission walkthrough has been completed or skipped, so it is shown at first run
// (and once to existing users after an update that adds new core permissions) - not on every start.
const PERMISSIONS_DONE_KEY = "aegis_permissions_walkthrough_v2";
async function permissionsWalkthroughDone(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(PERMISSIONS_DONE_KEY)) === "1";
  } catch {
    return true; // storage unavailable: never trap the user in the walkthrough
  }
}
function markPermissionsWalkthroughDone(): void {
  void AsyncStorage.setItem(PERMISSIONS_DONE_KEY, "1").catch(() => undefined);
}

/**
 * Entry into the app proper. A user with no registered face must enrol one
 * first so an SOS can only be switched off by them. If the check itself fails
 * (offline) we let them through rather than lock them out of safety features.
 */
async function enterApp(navigation: { replace: (name: "Home" | "FaceEnrollment") => void }) {
  // Auth is ready here: drain anything queued while signed out / offline.
  startIncidentSyncService();
  try {
    const { faces } = await faceRepository.getTrustedFaces();
    navigation.replace(faces.length === 0 ? "FaceEnrollment" : "Home");
  } catch (err) {
    console.warn("Face enrolment check failed, continuing to Home:", err);
    navigation.replace("Home");
  }
}

/**
 * SOS entry for buttons that are not the Home hero button (bottom-nav SOS, Safety Mode, live
 * tracking). A running SOS is simply reopened; otherwise the cancellable countdown runs first, so a
 * pocket touch can be cancelled before anything is sent.
 */
function startSosFromButton(navigation: { navigate: (...args: any[]) => void }) {
  if (getActiveIncidentId()) {
    navigation.navigate("Sos", { state: "active" });
    return;
  }
  requestSosCountdown({ source: "BUTTON", durationSecs: 4, reason: "SOS button" });
}

// Face verification pauses evidence capture; never leave it paused if the screen is slow or stuck.
const VERIFICATION_HOLD_MAX_MS = 10_000;
let verificationHoldTimer: ReturnType<typeof setTimeout> | null = null;
function clearVerificationHoldTimer() {
  if (verificationHoldTimer) clearTimeout(verificationHoldTimer);
  verificationHoldTimer = null;
}

function SplashRouteScreen({ navigation }: P<"Splash">) {
  // Restore a saved session (password session in AsyncStorage, or a Firebase phone-auth user) so the
  // user is not sent through Onboarding/Login again on every app start.
  useEffect(() => {
    let cancelled = false;
    const minSplash = new Promise<void>((r) => setTimeout(r, 2600));
    (async () => {
      let signedIn = false;
      try {
        signedIn = !!(await getPasswordSessionToken()) || !!auth.currentUser;
      } catch {
        signedIn = false;
      }
      await minSplash;
      if (cancelled) return;
      if (!signedIn) navigation.replace("Onboarding");
      else if (!(await permissionsWalkthroughDone())) navigation.replace("Permissions");
      else void enterApp(navigation);
    })();
    return () => {
      cancelled = true;
    };
  }, [navigation]);
  return <SplashScreen />;
}

function OnboardingRouteScreen({ navigation }: P<"Onboarding">) {
  const [step, setStep] = useState(0);
  const isLast = step === ONBOARDING_STEPS.length - 1;
  return (
    <OnboardingScreen
      step={step}
      onSkip={() => navigation.replace("Welcome")}
      onNext={() => (isLast ? navigation.replace("Welcome") : setStep(step + 1))}
    />
  );
}

function WelcomeRouteScreen({ navigation }: P<"Welcome">) {
  return (
    <WelcomeScreen
      onContinue={() => navigation.navigate("Phone")}
      onSecureLogin={() => navigation.navigate("Login")}
    />
  );
}

function LoginRouteScreen({ navigation }: P<"Login">) {
  return (
    <LoginScreen
      onBack={() => navigation.goBack()}
      onLoggedIn={async () => {
        const profile = await getMyProfile(true);
        if (profile) {
          await enterApp(navigation);
        } else {
          navigation.replace("Setup");
        }
      }}
      onUsePhoneOtp={() => navigation.replace("Phone")}
    />
  );
}

function PhoneRouteScreen({ navigation }: P<"Phone">) {
  return (
    <PhoneScreen
      onBack={() => navigation.goBack()}
      onContinue={(phone, confirmation) => {
        clearCurrentProfile();
        setPhoneConfirmation(confirmation);
        navigation.navigate("Otp", { phone });
      }}
    />
  );
}

function OtpRouteScreen({ navigation, route }: P<"Otp">) {
  const phone = route.params?.phone;
  const confirmation = getPhoneConfirmation();

  return (
    <OtpScreen
      phone={phone}
      confirmation={confirmation}
      onBack={() => navigation.goBack()}
      onVerified={(hasProfile) => {
        if (hasProfile) {
          void enterApp(navigation);
        } else {
          navigation.replace("Setup");
        }
      }}
    />
  );
}

const SETUP_ORDER = ["Name", "Blood", "Birthday", "Contacts", "Medical", "Done"] as const;
type SetupStep = (typeof SETUP_ORDER)[number];

function SetupRouteScreen({ navigation }: P<"Setup">) {
  const [step, setStep] = useState<SetupStep>("Name");
  const [saving, setSaving] = useState(false);

  const profileData = useRef<{
    full_name?: string;
    blood_group?: string;
    date_of_birth?: string;
    medical_notes?: string;
  }>({});

  const go = (s: SetupStep) => setStep(s);
  const back = () => go(SETUP_ORDER[Math.max(SETUP_ORDER.indexOf(step) - 1, 0)]);

  const advanceTo = (nextStep: SetupStep) => go(nextStep);

  const handleSaveAndComplete = async () => {
    setSaving(true);
    try {
      const savedProfile = await saveProfile(profileData.current);
      const userId = savedProfile?.id;

      if (userId) {
        const storedContacts = await contactStorageService.getStoredEmergencyContacts();
        if (storedContacts && storedContacts.length > 0) {
          const authHeader = await getAuthHeader();
          for (let i = 0; i < storedContacts.length; i++) {
            const contact = storedContacts[i];
            try {
              await fetch(`${API_BASE_URL}/emergency/contacts`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...authHeader },
                body: JSON.stringify({
                  user_id: userId,
                  name: contact.name,
                  phone: contact.phone,
                  relationship: contact.relation || "FRIEND",
                  priority: contact.priority ?? i + 1,
                }),
              });
            } catch (cErr) {
              console.warn("Failed to sync onboarding contact to backend:", cErr);
            }
          }
        }
      }

      setSaving(false);
      navigation.replace("Permissions");
    } catch (err: any) {
      setSaving(false);
      console.warn("Could not save profile to backend/database:", err);
      Alert.alert(
        "Couldn't save your profile",
        "We weren't able to reach the server to save your safety profile. Check your connection and try again.",
        [
          { text: "Continue anyway", style: "destructive", onPress: () => navigation.replace("Permissions") },
          { text: "Retry", onPress: handleSaveAndComplete },
        ]
      );
    }
  };

  if (step === "Name")
    return (
      <SetupNameScreen
        onBack={back}
        onNext={(name) => {
          profileData.current.full_name = name;
          advanceTo("Blood");
        }}
      />
    );
  if (step === "Blood")
    return (
      <SetupBloodScreen
        onBack={back}
        onNext={(blood) => {
          profileData.current.blood_group = blood;
          advanceTo("Birthday");
        }}
      />
    );
  if (step === "Birthday")
    return (
      <SetupDobScreen
        onBack={back}
        onNext={(dob) => {
          profileData.current.date_of_birth = dob;
          advanceTo("Contacts");
        }}
      />
    );
  if (step === "Contacts") return <SetupContactsScreen onBack={back} onNext={() => advanceTo("Medical")} onSkip={() => advanceTo("Medical")} />;
  if (step === "Medical")
    return (
      <SetupMedicalScreen
        onBack={back}
        onNext={(info) => {
          // Same format (and separator) as profileService.parseMedicalNotes expects.
          profileData.current.medical_notes =
            formatMedicalNotes(info?.allergies ?? "", info?.conditions ?? "", info?.notes ?? "") ?? undefined;
          advanceTo("Done");
        }}
        onSkip={() => advanceTo("Done")}
      />
    );
  return <SetupCompleteScreen onDone={handleSaveAndComplete} />;
}

function PermissionsRouteScreen({ navigation }: P<"Permissions">) {
  const [index, setIndex] = useState(0);
  const skipToHome = () => {
    markPermissionsWalkthroughDone();
    void enterApp(navigation);
  };
  const next = () => {
    if (index >= PERMISSIONS.length - 1) {
      markPermissionsWalkthroughDone();
      void enterApp(navigation);
      return;
    }
    setIndex((i) => i + 1);
  };
  return <PermissionScreen key={index} index={index} onAllow={next} onSkip={skipToHome} />;
}

function HomeRouteScreen({ navigation }: P<"Home">) {
  return (
    <HomeScreen
      onSos={() => navigation.navigate("Sos", { state: "active" })}
      onNotifications={() => navigation.navigate("Notifications")}
      onSafetyMode={() => navigation.navigate("SafetyMode")}
      onAssistant={() => navigation.navigate("Assistant")}
      onQuickAction={(action: string) => {
        if (action === "Safe Route") navigation.navigate("SafeRoute");
        else if (action === "Risk Zones") navigation.navigate("RiskZone");
        else if (action === "Live Map") navigation.navigate("SafeRoute");
        else if (action === "Share Live") {
          // Reuse the running share (e.g. an SOS stream) or start a real one: never a demo session.
          let sessionId = getActiveSharingSessionId();
          if (!sessionId) {
            sessionId = generateTrackingSessionId("share");
            void startLiveLocationSharing(sessionId);
          }
          navigation.navigate("FamilyLiveTracking", { sessionId, role: "sender" });
        }
        else if (action === "Nearby Help") navigation.navigate("NearbyHelp");
        else if (action === "AI Assistant") navigation.navigate("Assistant");
        else if (action === "Report Area") navigation.navigate("Report");
        else if (action === "Contacts") navigation.navigate("Profile");
        else if (action === "Fake Call") navigation.navigate("FakeCall");
        else if (action === "Register Face") navigation.navigate("FaceRegistration");

        else if (action === "Voice SOS") navigation.navigate("VoiceTriggerConfig");
      }}
      onTab={(t: TabKey) => {
        if (t === "safety") navigation.navigate("Safety");
        else if (t === "history") navigation.navigate("History");
        else if (t === "profile") navigation.navigate("Profile");
      }}
    />
  );
}

function SafetyRouteScreen({ navigation }: P<"Safety">) {
  return (
    <SafetyScreen
      onTab={(t: TabKey) => {
        if (t === "home") navigation.navigate("Home");
        else if (t === "history") navigation.navigate("History");
        else if (t === "profile") navigation.navigate("Profile");
      }}
      onSafetyMode={() => navigation.navigate("SafetyMode")}
      onSafeRoute={() => navigation.navigate("SafeRoute")}
      onNearby={() => navigation.navigate("NearbyHelp")}
      onContacts={() => navigation.navigate("Profile")}
      onAssistant={() => navigation.navigate("Assistant")}
      onSos={() => startSosFromButton(navigation)}
      onRiskZone={() => navigation.navigate("RiskZone")}
    />
  );
}

function SafetyModeRouteScreen({ navigation }: P<"SafetyMode">) {
  return (
    <SafetyModeScreen
      onDone={() => navigation.navigate("Home")}
      onSos={() => startSosFromButton(navigation)}
    />
  );
}

function HistoryRouteScreen({ navigation }: P<"History">) {
  return (
    <HistoryScreen
      onTab={(t: TabKey) => {
        if (t === "home") navigation.navigate("Home");
        else if (t === "safety") navigation.navigate("Safety");
        else if (t === "profile") navigation.navigate("Profile");
      }}
      onOpen={(incidentId?: string) => navigation.navigate("IncidentDetail", { incidentId })}
      onAssistant={() => navigation.navigate("Assistant")}
      onSos={() => startSosFromButton(navigation)}
    />
  );
}

function IncidentDetailRouteScreen({ route, navigation }: P<"IncidentDetail">) {
  const incidentId = route.params?.incidentId || route.params?.id || "";
  return (
    <IncidentDetailScreen
      incidentId={incidentId}
      onBack={() => navigation.goBack()}
      onOpenTimeline={() => navigation.navigate("IncidentTimeline", { incidentId })}
    />
  );
}

function IncidentTimelineRouteScreen({ route, navigation }: P<"IncidentTimeline">) {
  return (
    <IncidentTimelineScreen
      incidentId={route.params.incidentId}
      onBack={() => navigation.goBack()}
      onOpenRecordings={() => navigation.navigate("MyRecordings")}
    />
  );
}

function ProfileRouteScreen({ navigation }: P<"Profile">) {
  return (
    <ProfileScreen
      onTab={(t: TabKey) => {
        if (t === "home") navigation.navigate("Home");
        else if (t === "safety") navigation.navigate("Safety");
        else if (t === "history") navigation.navigate("History");
      }}
      onSettings={() => navigation.navigate("Settings")}
      onPrivacy={() => navigation.navigate("DataPrivacy")}
      onAssistant={() => navigation.navigate("Assistant")}
      onSos={() => startSosFromButton(navigation)}
      onManageContacts={() => navigation.navigate("ManageContacts")}
      onSafetyCircle={() => navigation.navigate("SafetyCircle")}
      onLoggedOut={() => navigation.reset({ index: 0, routes: [{ name: "Welcome" }] })}
    />
  );
}

function DataPrivacyRouteScreen({ navigation }: P<"DataPrivacy">) {
  return (
    <DataPrivacyScreen
      onBack={() => navigation.goBack()}
      onActivityLog={() => navigation.navigate("ActivityLog")}
      onRecordings={() => navigation.navigate("MyRecordings")}
    />
  );
}

function ActivityLogRouteScreen({ navigation }: P<"ActivityLog">) {
  return <ActivityLogScreen onBack={() => navigation.goBack()} />;
}

function MyRecordingsRouteScreen({ navigation }: P<"MyRecordings">) {
  return (
    <RecordingsScreen
      onBack={() => navigation.goBack()}
      onVerifyThen={(action) => {
        setVerifiedAction(action);
        navigation.navigate("PrivacyFaceGate");
      }}
    />
  );
}

/** Face check in front of destructive privacy actions: runs the pending action only on success. */
function PrivacyFaceGateRouteScreen({ navigation }: P<"PrivacyFaceGate">) {
  return (
    <FaceVerificationScreen
      requireSelf
      onVerified={() => {
        navigation.goBack();
        void runVerifiedAction();
      }}
      onFailed={() => {
        cancelVerifiedAction();
        navigation.goBack();
      }}
    />
  );
}

function ManageContactsRouteScreen({ navigation }: P<"ManageContacts">) {
  return <ManageContactsScreen onBack={() => navigation.goBack()} />;
}

function SafetyCircleRouteScreen({ navigation }: P<"SafetyCircle">) {
  return <SafetyCircleScreen onBack={() => navigation.goBack()} />;
}

function SosRouteScreen({ navigation, route }: P<"Sos">) {
  const sosState = route.params?.state ?? "active";
  return (
    <SosScreen
      state={sosState}
      triggerSource={route.params?.triggerSource}
      onEnd={() => navigation.setParams({ state: "confirm" })}
      onKeepRunning={() => navigation.setParams({ state: "active" })}
      onCancelConfirm={() => {
        // One hardware camera: free it from evidence capture before the face check opens it.
        void pauseEvidenceCameraForVerification().finally(() => {
          clearVerificationHoldTimer();
          verificationHoldTimer = setTimeout(() => {
            verificationHoldTimer = null;
            resumeEvidenceCameraAfterVerification(); // auto-resume: evidence must not stay paused
          }, VERIFICATION_HOLD_MAX_MS);
          navigation.navigate("FaceVerification");
        });
      }}
      onDone={() => navigation.replace("Home")}
    />
  );
}

function FaceVerificationRouteScreen({
  navigation,
}: P<"FaceVerification">) {
  const verified = useRef(false);
  // Leaving without a successful check (back button / failure): the SOS is still running, so
  // give the camera back to evidence capture. On success the SOS is ending and cancelSOS stops it.
  useEffect(
    () => () => {
      clearVerificationHoldTimer();
      if (!verified.current) resumeEvidenceCameraAfterVerification();
    },
    [],
  );
  return (
    <FaceVerificationScreen
      purpose="sos_stop"
      requireSelf
      onVerified={() => {
        clearVerificationHoldTimer();
        verified.current = true; // cancelSOS (via the cancelled Sos state) stops the recorders
        // Back to the SOS screen in its "cancelled" state, which ends the incident (cancelSOS).
        navigation.popTo("Sos", { state: "cancelled" });
      }}
      onFailed={() => navigation.goBack()}
    />
  );
}

function FaceEnrollmentRouteScreen({ navigation }: P<"FaceEnrollment">) {
  return <FaceEnrollmentScreen onEnrolled={() => navigation.replace("Home")} />;
}

function FaceRegistrationRouteScreen({
  navigation,
}: P<"FaceRegistration">) {
  return (
    <FaceRegistrationScreen
      onDone={() => navigation.goBack()}
      onRequireVerify={(proceed) => {
        // Seeing the registered list is free; adding a person needs the owner's own face first.
        setVerifiedAction(async () => proceed());
        navigation.navigate("PrivacyFaceGate");
      }}
    />
  );
}

function ReportRouteScreen({ navigation }: P<"Report">) {
  return (
    <ReportScreen
      onBack={() => navigation.goBack()}
      onSubmitDone={() => navigation.replace("Home")}
      onViewCommunity={() => navigation.replace("CommunityReports")}
    />
  );
}



function CommunityReportsRouteScreen({ navigation }: P<"CommunityReports">) {
  return <CommunityReportsScreen onBack={() => navigation.goBack()} onReportNew={() => navigation.navigate("Report")} />;
}

function NewIncidentRouteScreen({ navigation }: P<"NewIncident">) {
  return <NewIncidentScreen onBack={() => navigation.goBack()} onCreated={(id) => navigation.replace("IncidentDetail", { id })} />;
}

function UploadEvidenceRouteScreen({ navigation, route }: P<"UploadEvidence">) {
  return <UploadEvidenceScreen incidentId={route.params?.incidentId} onBack={() => navigation.goBack()} onDone={() => navigation.goBack()} />;
}

function EvidenceDetailRouteScreen({ navigation, route }: P<"EvidenceDetail">) {
  return <EvidenceDetailScreen id={route.params?.id} onBack={() => navigation.goBack()} />;
}

function FakeCallRouteScreen({ navigation }: P<"FakeCall">) {
  return <FakeCallScreen onBack={() => navigation.goBack()} />;
}

function RiskZoneRouteScreen({ navigation, route }: P<"RiskZone">) {
  return (
    <RiskMapScreen
      initialLat={route.params?.lat}
      initialLng={route.params?.lng}
      onBack={() => navigation.goBack()}
    />
  );
}

function IncomingCallRouteScreen({ route, navigation }: P<"IncomingCall">) {
  return <IncomingCallScreen routeParams={route.params} onEnd={() => navigation.goBack()} />;
}

function FamilyLiveTrackingRouteScreen({ navigation, route }: P<"FamilyLiveTracking">) {
  return (
    <FamilyLiveTrackingScreen
      sessionId={route.params?.sessionId}
      destinationName={route.params?.destinationName}
      destinationLat={route.params?.destinationLat}
      destinationLng={route.params?.destinationLng}
      role={route.params?.role}
      onBack={() => navigation.goBack()}
      onEmergencyAlert={() => startSosFromButton(navigation)}
    />
  );
}
function AdminDashboardRouteScreen({ navigation }: P<"AdminDashboard">) {
  return (
    <AdminDashboardScreen
      onBack={() => navigation.goBack()}
      onUsers={() => navigation.navigate("AdminUsers")}
      onIncidents={() => navigation.navigate("AdminIncidents")}
    />
  );
}

function AdminUsersRouteScreen({ navigation }: P<"AdminUsers">) {
  return <AdminUsersScreen onBack={() => navigation.goBack()} />;
}

function AdminIncidentsRouteScreen({ navigation }: P<"AdminIncidents">) {
  return <AdminIncidentsScreen onBack={() => navigation.goBack()} />;
}

function WebAdminNavigator({ onSignOut }: { onSignOut: () => void }) {
  return (
    <Stack.Navigator initialRouteName="AdminDashboard" screenOptions={{ headerShown: false }}>
      <Stack.Screen name="AdminDashboard">
        {({ navigation }: P<"AdminDashboard">) => (
          <AdminDashboardScreen
            onUsers={() => navigation.navigate("AdminUsers")}
            onIncidents={() => navigation.navigate("AdminIncidents")}
            onSignOut={onSignOut}
          />
        )}
      </Stack.Screen>
      <Stack.Screen name="AdminUsers" component={AdminUsersRouteScreen} />
      <Stack.Screen name="AdminIncidents" component={AdminIncidentsRouteScreen} />
    </Stack.Navigator>
  );
}

function WebAdminApp() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    loadAdminSession().then((ok: boolean) => alive && setAuthed(ok));
    return () => {
      alive = false;
    };
  }, []);
  if (authed === null) return null;
  if (!authed) return <AdminAuthScreen onAuthed={() => setAuthed(true)} />;
  return (
    <NavigationContainer>
      <WebAdminNavigator onSignOut={() => void adminLogout().then(() => setAuthed(false))} />
    </NavigationContainer>
  );
}

const AUTH_ROUTES_NO_SHAKE = new Set(["Splash", "Onboarding", "Welcome", "Login", "Phone", "Otp", "Setup", "Permissions", "IncomingCall"]);

function MobileApp() {
  const navigationRef = useNavigationContainerRef<RootStackParamList>();

  // Evidence uploads: drain the persisted queue now, whenever connectivity returns and on foreground.
  useEffect(() => {
    startEvidenceUploadService();
    // Offline incident events / GPS points / SOS start+end syncs: drain now and on connectivity regain.
    startIncidentSyncService();
  }, []);

  // A process kill during an SOS must not leave it orphaned: resume sharing and reopen the SOS
  // screen (the user can end it from there). Waits until the navigator is ready and past login.
  useEffect(() => {
    let cancelled = false;
    const tryResume = async () => {
      for (let i = 0; i < 20 && !cancelled; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        if (!navigationRef.isReady()) continue;
        const current = navigationRef.getCurrentRoute()?.name;
        if (!current || current === "Splash") continue;
        const id = await resumeActiveSOS().catch(() => null);
        if (id && !cancelled && current !== "Sos") navigationRef.navigate("Sos", { state: "active" });
        return;
      }
    };
    void tryResume();
    return () => {
      cancelled = true;
    };
  }, [navigationRef]);

  // Tapping the persistent "SOS Activated" notification opens the running SOS screen.
  useEffect(() => {
    let sub: { remove: () => void } | undefined;
    try {
      if (typeof Notifications.addNotificationResponseReceivedListener === "function") {
        sub = Notifications.addNotificationResponseReceivedListener((response) => {
          const data = response?.notification?.request?.content?.data as { incidentId?: string } | undefined;
          if (data?.incidentId && navigationRef.isReady() && getActiveIncidentId()) {
            navigationRef.navigate("Sos", { state: "active" });
          }
        });
      }
    } catch {
      /* notifications unavailable */
    }
    return () => sub?.remove();
  }, [navigationRef]);

  // Single shake path: the cancellable countdown (SosCountdownHost). Ignored while signed out
  // or when an SOS is already on screen, so a shake cannot restart or double-trigger it.
  useShakeDetector(() => {
    if (!navigationRef.isReady()) return;
    const current = navigationRef.getCurrentRoute()?.name;
    if (!current || current === "Sos" || AUTH_ROUTES_NO_SHAKE.has(current)) return;
    // An SOS is already running (user is on Home/another screen): a shake must not start a second one.
    if (getActiveIncidentId()) return;
    requestSosCountdown({ source: "SHAKE", durationSecs: 4, reason: "Shake detected" });
  });

  useEffect(() => {
    const subscription = addEmergencyActionListener((action: string) => {
      if (navigationRef.isReady()) {
        if (action === "SOS") {
          navigationRef.navigate("Sos", { state: "active" });
        } else if (action === "LIVE_LOCATION") {
          navigationRef.navigate("Home");
        } else if (action === "FAKE_CALL") {
          navigationRef.navigate("IncomingCall");
        }
      }
    });
    const unsubNotificationTaps = listenForFakeCallTaps(() => {
      if (navigationRef.isReady()) {
        navigationRef.navigate("IncomingCall");
      }
    });
    return () => {
      subscription.remove();
      unsubNotificationTaps();
    };
  }, [navigationRef]);

  let prefixes = ["aegis://", "aegiswomensafety://"];
  try {
    const defaultUrl = Linking.createURL("/");
    if (defaultUrl) prefixes.unshift(defaultUrl);
  } catch {
    // Fallback in test / node environments
  }

  const linking = {
    prefixes,
    config: {
      screens: {
        IncomingCall: "fakecall",
      },
    },
  };

  return (
    <NavigationContainer
      ref={navigationRef}
      linking={linking}
      onReady={() => sentryNavIntegration.registerNavigationContainer(navigationRef)}
    >
      <>
      <EvidenceCameraHost />
      <SosCountdownHost
        onFire={(source) => {
          if (!navigationRef.isReady()) return false;
          navigationRef.navigate("Sos", { state: "active", triggerSource: source });
          return true;
        }}
      />
      <Stack.Navigator initialRouteName="Splash" screenOptions={{ headerShown: false }}>
        <Stack.Screen name="Splash" component={SplashRouteScreen} />
        <Stack.Screen name="Onboarding" component={OnboardingRouteScreen} />
        <Stack.Screen name="Welcome" component={WelcomeRouteScreen} />
        <Stack.Screen name="Login" component={LoginRouteScreen} />
        <Stack.Screen name="Phone" component={PhoneRouteScreen} />
        <Stack.Screen name="Otp" component={OtpRouteScreen} />
        <Stack.Screen name="Setup" component={SetupRouteScreen} />
        <Stack.Screen name="Permissions" component={PermissionsRouteScreen} />
        <Stack.Screen name="Home" component={HomeRouteScreen} options={{ animation: "none" }} />
        <Stack.Screen name="Safety" component={SafetyRouteScreen} options={{ animation: "none" }} />
        <Stack.Screen name="SafetyMode" component={SafetyModeRouteScreen} />
        <Stack.Screen name="History" component={HistoryRouteScreen} options={{ animation: "none" }} />
        <Stack.Screen name="Profile" component={ProfileRouteScreen} options={{ animation: "none" }} />
        <Stack.Screen name="Sos" component={SosRouteScreen} />
        <Stack.Screen name="SafeRoute">
          {({ navigation }: P<"SafeRoute">) => (
            <SafeRouteScreen
              onBack={() => navigation.goBack()}
              onOpenFamilyTracking={(params) => navigation.navigate("FamilyLiveTracking", params)}
            />
          )}
        </Stack.Screen>
        <Stack.Screen name="FamilyLiveTracking" component={FamilyLiveTrackingRouteScreen} />
        <Stack.Screen name="FaceVerification" component={FaceVerificationRouteScreen} />
        <Stack.Screen name="FaceRegistration" component={FaceRegistrationRouteScreen} />
        <Stack.Screen
          name="FaceEnrollment"
          component={FaceEnrollmentRouteScreen}
          options={{ gestureEnabled: false }}
        />
        <Stack.Screen name="NearbyHelp" component={NearbyHelpScreen} />
        <Stack.Screen name="Assistant" component={AssistantScreen} />
        <Stack.Screen name="Report" component={ReportRouteScreen} />
        <Stack.Screen name="CommunityReports" component={CommunityReportsRouteScreen} />
        <Stack.Screen name="Notifications" component={NotificationsScreen} />
        <Stack.Screen name="Settings" component={SettingsScreen} />
        <Stack.Screen name="DataPrivacy" component={DataPrivacyRouteScreen} />
        <Stack.Screen name="ActivityLog" component={ActivityLogRouteScreen} />
        <Stack.Screen name="MyRecordings" component={MyRecordingsRouteScreen} />
        <Stack.Screen name="IncidentTimeline" component={IncidentTimelineRouteScreen} />
        <Stack.Screen name="PrivacyFaceGate" component={PrivacyFaceGateRouteScreen} />
        <Stack.Screen name="ManageContacts" component={ManageContactsRouteScreen} />
        <Stack.Screen name="SafetyCircle" component={SafetyCircleRouteScreen} />
        <Stack.Screen name="NewIncident" component={NewIncidentRouteScreen} />
        <Stack.Screen name="IncidentDetail" component={IncidentDetailRouteScreen} />
        <Stack.Screen name="UploadEvidence" component={UploadEvidenceRouteScreen} />
        <Stack.Screen name="EvidenceDetail" component={EvidenceDetailRouteScreen} />
        <Stack.Screen name="HomeStub" component={HomeStubScreen} />
        <Stack.Screen name="Wearable" component={WearableScreen} />
        <Stack.Screen name="AdminDashboard" component={AdminDashboardRouteScreen} />
        <Stack.Screen name="AdminUsers" component={AdminUsersRouteScreen} />
        <Stack.Screen name="AdminIncidents" component={AdminIncidentsRouteScreen} />
        <Stack.Screen name="VoiceTriggerConfig" component={VoiceTriggerConfigScreen} />
        <Stack.Screen name="VoiceTraining" component={VoiceTrainingScreen} />
        <Stack.Screen name="FakeCall" component={FakeCallRouteScreen} />
        <Stack.Screen name="IncomingCall" component={IncomingCallRouteScreen} />
        <Stack.Screen name="RiskZone" component={RiskZoneRouteScreen} />
      </Stack.Navigator>
      {/* Rendered after the navigator so it paints above every screen (Android + iOS). */}
      <SafetyPhotoNotice />
      </>
    </NavigationContainer>
  );
}

export function RootStack() {
  return Platform.OS === "web" ? <WebAdminApp /> : <MobileApp />;
}

