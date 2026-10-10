import React from "react";
import { render, waitFor } from "@testing-library/react-native";

import { FaceVerificationScreen } from "./FaceVerificationScreen";
import { faceRepository } from "./faceRepository";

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
