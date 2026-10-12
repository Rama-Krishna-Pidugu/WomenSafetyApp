import { render, screen, fireEvent, act, cleanup } from "@testing-library/react-native";
import { RootStack } from "./RootStack";

// Signed-out by default so the first-run walk-through is exercised; a test below flips it.
const mockSession = { token: null as string | null };
jest.mock("../services/firebaseConfig", () => ({
  ...jest.requireActual("../services/firebaseConfig"),
  auth: { currentUser: null },
  getPasswordSessionToken: jest.fn(async () => mockSession.token),
}));

// Cut the Supabase data layer so the stack renders without network/native deps.
jest.mock("../data/evidence", () => ({
  listEvidence: jest.fn().mockResolvedValue([]),
  getEvidence: jest.fn(),
  getAccessLog: jest.fn(),
  deleteEvidence: jest.fn(),
  uploadEvidenceFile: jest.fn(),
}));
jest.mock("../data/incidents", () => ({
  listIncidents: jest.fn().mockResolvedValue([]),
  createIncident: jest.fn(),
}));
jest.mock("../data/admin", () => ({
  getOverview: jest.fn(),
  getIncidentAnalytics: jest.fn(),
  getHotspots: jest.fn(),
  getHealth: jest.fn(),
  listUsers: jest.fn(),
  updateUser: jest.fn(),
}));

test("walks Splash (auto-advance) -> Onboarding (skip) -> Welcome -> Phone", async () => {
  jest.setTimeout(20000);
  jest.useFakeTimers();
  try {
    await render(<RootStack />);

    expect(screen.getByText("Securing your session")).toBeTruthy();

    await act(async () => {
      jest.advanceTimersByTime(2600);
    });
    expect(await screen.findByText("Your personal safety companion")).toBeTruthy();

    await act(async () => {
      fireEvent.press(screen.getByText("Skip"));
    });
    expect(await screen.findByText("Continue with phone number")).toBeTruthy();

    await act(async () => {
      fireEvent.press(screen.getByText("Continue with phone number"));
    });
    expect(await screen.findByText("What's your number?")).toBeTruthy();
  } finally {
    jest.useRealTimers();
  }
}, 20000);

test("a saved session skips Onboarding/Login and goes straight into the app", async () => {
  jest.useFakeTimers();
  mockSession.token = "aegis_session.saved";
  try {
    await render(<RootStack />);
    await act(async () => {
      jest.advanceTimersByTime(2600);
    });
    expect(screen.queryByText("Your personal safety companion")).toBeNull();
    expect(screen.queryByText("Continue with phone number")).toBeNull();
  } finally {
    mockSession.token = null;
    jest.useRealTimers();
  }
}, 20000);
