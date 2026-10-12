import React from "react";
import { render, waitFor } from "@testing-library/react-native";

import { FaceVerificationScreen } from "./FaceVerificationScreen";
import { faceRepository } from "./faceRepository";
import { saveAndQueueIntruderFace } from "./intruderCapture";

let mockCapture: ((uri: string) => Promise<void>) | undefined;
let mockProps: { status?: string; message?: string; detail?: string } = {};

jest.mock("./FaceCamera", () => ({
  FaceCamera: (props: any) => {
    mockCapture = props.onCapture;
    mockProps = props;
    return null;
  },
}));
jest.mock("./faceRepository", () => ({ faceRepository: { verifyFace: jest.fn() } }));
jest.mock("./intruderCapture", () => ({ saveAndQueueIntruderFace: jest.fn() }));

const verifyFace = faceRepository.verifyFace as jest.Mock;

function verified(relationship: string) {
  verifyFace.mockResolvedValue({
    success: true,
    verified: true,
    match: { id: "f1", name: "Someone", relationship },
  });
}

async function run(props: React.ComponentProps<typeof FaceVerificationScreen>) {
  await render(<FaceVerificationScreen {...props} />);
  await mockCapture!("file://face.jpg");
}

describe("FaceVerificationScreen requireSelf", () => {
  afterEach(() => jest.restoreAllMocks());
  const WAIT = { timeout: 3000 };

  it("accepts any trusted face by default (SOS cancel)", async () => {
    verified("Mother");
    const onVerified = jest.fn();
    await run({ onVerified });
    await waitFor(() => expect(onVerified).toHaveBeenCalledWith(expect.objectContaining({ relationship: "Mother" })), WAIT);
  });

  it("rejects a trusted person's face when only the owner may proceed", async () => {
    verified("Mother");
    const onVerified = jest.fn();
    await run({ onVerified, requireSelf: true });
    expect(onVerified).not.toHaveBeenCalled();
    await waitFor(() => expect(mockProps.message).toBe("Only you can do this"), WAIT);
    expect(mockProps.status).toBe("error");
  });

  it("accepts the owner's own face when required", async () => {
    verified("Self");
    const onVerified = jest.fn();
    await run({ onVerified, requireSelf: true });
    await waitFor(() => expect(onVerified).toHaveBeenCalled(), WAIT);
  });
});

describe("FaceVerificationScreen purpose=sos_stop", () => {
  const WAIT = { timeout: 3000 };
  const queue = saveAndQueueIntruderFace as jest.Mock;
  beforeEach(() => {
    queue.mockClear();
    verifyFace.mockReset();
  });

  it("asks the server for the sos_stop purpose", async () => {
    verified("Self");
    await run({ purpose: "sos_stop", onVerified: jest.fn() });
    expect(verifyFace).toHaveBeenCalledWith("file://face.jpg", "sos_stop");
  });

  it("stops the SOS only for the owner's own face", async () => {
    verified("Self");
    const onVerified = jest.fn();
    await run({ purpose: "sos_stop", onVerified });
    await waitFor(() => expect(onVerified).toHaveBeenCalled(), WAIT);
  });

  it("never lets a trusted person's face through, even if the server said verified", async () => {
    verified("Mother");
    const onVerified = jest.fn();
    await run({ purpose: "sos_stop", onVerified });
    expect(onVerified).not.toHaveBeenCalled();
    await waitFor(() => expect(mockProps.status).toBe("error"), WAIT);
  });

  it("on rejection keeps the SOS running and queues the probe photo as intruder evidence", async () => {
    verifyFace.mockResolvedValue({
      success: true,
      verified: false,
      mismatch_capture_requested: true,
      message: "This is not the account owner's face. The SOS is still active.",
    });
    const onVerified = jest.fn();
    await run({ purpose: "sos_stop", onVerified, incidentId: "inc-1" });
    await waitFor(() => expect(mockProps.message).toBe("Not the account owner"), WAIT);
    expect(onVerified).not.toHaveBeenCalled();
    expect(queue).toHaveBeenCalledWith("file://face.jpg", "inc-1");
  });

  it("does not queue evidence when the server did not request a capture", async () => {
    verifyFace.mockResolvedValue({ success: true, verified: false });
    await run({ purpose: "sos_stop", onVerified: jest.fn() });
    await waitFor(() => expect(mockProps.status).toBe("error"), WAIT);
    expect(queue).not.toHaveBeenCalled();
  });

  it("fails closed on a network error: no success, SOS keeps running, nothing queued", async () => {
    verifyFace.mockRejectedValue(new Error("Network Error"));
    const onVerified = jest.fn();
    await run({ purpose: "sos_stop", onVerified });
    await waitFor(() => expect(mockProps.status).toBe("error"), WAIT);
    expect(onVerified).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
  });
});
