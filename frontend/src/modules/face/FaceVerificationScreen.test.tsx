import React from "react";
import { Alert } from "react-native";
import { render, waitFor } from "@testing-library/react-native";

import { FaceVerificationScreen } from "./FaceVerificationScreen";
import { faceRepository } from "./faceRepository";

let mockCapture: ((uri: string) => Promise<void>) | undefined;

jest.mock("./FaceCamera", () => ({
  FaceCamera: ({ onCapture }: { onCapture: (uri: string) => Promise<void> }) => {
    mockCapture = onCapture;
    return null;
  },
}));
jest.mock("./faceRepository", () => ({ faceRepository: { verifyFace: jest.fn() } }));

const verifyFace = faceRepository.verifyFace as jest.Mock;

function verified(relationship: string) {
  verifyFace.mockResolvedValue({
    success: true,
    verified: true,
    match: { id: "f1", name: "Someone", relationship },
  });
}

async function run(props: React.ComponentProps<typeof FaceVerificationScreen>) {
  const alert = jest.spyOn(Alert, "alert").mockImplementation((_t, _m, buttons) => {
    buttons?.[0]?.onPress?.();
  });
  await render(<FaceVerificationScreen {...props} />);
  await mockCapture!("file://face.jpg");
  return alert;
}

describe("FaceVerificationScreen requireSelf", () => {
  afterEach(() => jest.restoreAllMocks());

  it("accepts any trusted face by default (SOS cancel)", async () => {
    verified("Mother");
    const onVerified = jest.fn();
    await run({ onVerified });
    await waitFor(() => expect(onVerified).toHaveBeenCalledWith(expect.objectContaining({ relationship: "Mother" })));
  });

  it("rejects a trusted person's face when only the owner may proceed", async () => {
    verified("Mother");
    const onVerified = jest.fn();
    const alert = await run({ onVerified, requireSelf: true });
    expect(onVerified).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith("Only you can do this", expect.any(String));
  });

  it("accepts the owner's own face when required", async () => {
    verified("Self");
    const onVerified = jest.fn();
    await run({ onVerified, requireSelf: true });
    await waitFor(() => expect(onVerified).toHaveBeenCalled());
  });
});
