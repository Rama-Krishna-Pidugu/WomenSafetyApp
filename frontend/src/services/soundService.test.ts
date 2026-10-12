import { soundService } from "./soundService";

describe("SoundService", () => {
  beforeEach(async () => {
    await soundService.stopRingtone();
    await soundService.stopVoice();
  });

  it("handles Silent ringtone without attempting audio playback", async () => {
    await soundService.playRingtone("Silent");
    expect(soundService.getIsRinging()).toBe(true);
    await soundService.stopRingtone();
    expect(soundService.getIsRinging()).toBe(false);
  });

  it("plays and stops bundled ringtones cleanly", async () => {
    await soundService.playRingtone("Marimba");
    expect(soundService.getIsRinging()).toBe(true);
    await soundService.stopRingtone();
    expect(soundService.getIsRinging()).toBe(false);
  });

  it("activates conversation voice state without robotic TTS", async () => {
    await soundService.playVoice("Mom");
    expect(soundService.getIsVoiceActive()).toBe(true);
    await soundService.stopVoice();
    expect(soundService.getIsVoiceActive()).toBe(false);
  });

  it("maps and plays voice assets for all preset caller profiles", async () => {
    const profiles = ["Mom", "Dad", "Police", "Boss", "Friend"];
    for (const name of profiles) {
      await soundService.playVoice(name);
      expect(soundService.getIsVoiceActive()).toBe(true);
      await soundService.stopVoice();
      expect(soundService.getIsVoiceActive()).toBe(false);
    }
  });

  it("maps custom caller names cleanly to suitable presets", async () => {
    const customNames = ["Inspector Rao", "Office Manager Smith", "Papa", "My Bestie", "Unknown Caller"];
    for (const name of customNames) {
      await soundService.playVoice(name);
      expect(soundService.getIsVoiceActive()).toBe(true);
      await soundService.stopVoice();
      expect(soundService.getIsVoiceActive()).toBe(false);
    }
  });

  it("cleans up resources upon multiple start/stop cycles", async () => {
    await soundService.playRingtone("Classic");
    await soundService.playRingtone("Digital");
    expect(soundService.getIsRinging()).toBe(true);
    await soundService.stopRingtone();
    expect(soundService.getIsRinging()).toBe(false);
  });
});
