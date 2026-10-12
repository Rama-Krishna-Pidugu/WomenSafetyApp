jest.mock("../../../api/apiClient", () => ({ apiClient: { post: jest.fn() } }));
import { apiClient } from "../../../api/apiClient";
import { geminiService, AI_CHAT_TIMEOUT_MS } from "./geminiService";

describe("geminiService (backend proxy)", () => {
  beforeEach(() => jest.clearAllMocks());

  it("posts to /api/v1/ai/chat with message, context and history, client timeout", async () => {
    (apiClient.post as jest.Mock).mockResolvedValue({ data: { reply: " hello ", model: "m", source: "gemini" } });
    const out = await geminiService.generateResponse("hi", "NORMAL_CHAT", "sys", { lat: 1, lng: 2, address: "a" }, [
      { role: "user", text: "x" },
    ]);
    expect(out).toBe("hello");
    const [path, body, cfg] = (apiClient.post as jest.Mock).mock.calls[0];
    expect(path).toBe("/api/v1/ai/chat");
    expect(body).toEqual({ message: "hi", context: { lat: 1, lng: 2, address: "a" }, history: [{ role: "user", text: "x" }] });
    expect(cfg.timeout).toBe(AI_CHAT_TIMEOUT_MS);
  });

  it("falls back to deterministic guidance when the call fails", async () => {
    (apiClient.post as jest.Mock).mockRejectedValue(new Error("timeout"));
    const out = await geminiService.generateResponse("police?", "POLICE_LOOKUP");
    expect(out).toContain("112");
  });

  it("throws for generic chat so aiService uses its offline reply", async () => {
    (apiClient.post as jest.Mock).mockRejectedValue(new Error("timeout"));
    await expect(geminiService.generateResponse("hi", "NORMAL_CHAT")).rejects.toThrow();
  });

  it("falls back on an empty reply", async () => {
    (apiClient.post as jest.Mock).mockResolvedValue({ data: { reply: "" } });
    expect(await geminiService.generateResponse("hi", "EMERGENCY")).toContain("EMERGENCY");
  });
});
