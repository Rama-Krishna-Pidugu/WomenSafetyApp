/**
 * Module 8: Sound Service
 * Manages ringtone playback and voice conversation audio for Fake Call.
 * Resolves local bundled audio assets and handles audio lifecycle cleanly.
 */

import { fakeCallLogger } from "./fakeCallLogger";

// Ringtone asset mapping (locally bundled)

const RINGTONE_ASSETS: Record<string, any> = {
  Marimba: require("../../assets/fakecall/ringtone_marimba.wav"),
  Classic: require("../../assets/fakecall/ringtone_classic.wav"),
  Digital: require("../../assets/fakecall/ringtone_digital.wav"),
};

// User-provided authentic audio recording (from women.jpeg, packaged as MP3 audio)
const WOMEN_RECORDING_ASSET = require("../../assets/fakecall/women.mp3");

// Voice conversation asset mapping (locally bundled)
const VOICE_ASSETS: Record<string, any> = {
  mom: WOMEN_RECORDING_ASSET,
  friend: WOMEN_RECORDING_ASSET,
  women: WOMEN_RECORDING_ASSET,
  dad: require("../../assets/fakecall/fc_voice_dad.wav"),
  police: require("../../assets/fakecall/fc_voice_police.wav"),
  boss: require("../../assets/fakecall/fc_voice_boss.wav"),
};

// Required human conversation recordings definition
export interface HumanVoiceSpec {
  presetId: string;
  speaker: string;
  gender: "Female" | "Male";
  script: string;
  assetFile: string;
}

export const REQUIRED_HUMAN_VOICE_ASSETS: Record<string, HumanVoiceSpec> = {
  mom: {
    presetId: "mom",
    speaker: "Mom",
    gender: "Female",
    script: "Hi! Where are you? I've been waiting outside. Please hurry up and meet me.",
    assetFile: "women.jpeg",
  },
  dad: {
    presetId: "dad",
    speaker: "Dad",
    gender: "Male",
    script: "Hello, I just reached the corner. Stay right where you are, I'm heading towards you now.",
    assetFile: "assets/fakecall/fc_voice_dad.wav",
  },
  police: {
    presetId: "police",
    speaker: "Police Officer",
    gender: "Male",
    script: "This is Control Room. We have your GPS coordinates locked and an escort unit is en route.",
    assetFile: "assets/fakecall/fc_voice_police.wav",
  },
  boss: {
    presetId: "boss",
    speaker: "Office Manager",
    gender: "Male",
    script: "Hi, following up on our team call. Are you almost here? Let us know once you arrive.",
    assetFile: "assets/fakecall/fc_voice_boss.wav",
  },
  friend: {
    presetId: "friend",
    speaker: "Friend",
    gender: "Female",
    script: "Hey! Are you still on your way? Call me back as soon as you get this.",
    assetFile: "assets/fakecall/fc_voice_friend.wav",
  },
  // Backward compatibility aliases
  female_mom: {
    presetId: "mom",
    speaker: "Mom",
    gender: "Female",
    script: "Hi! Where are you? I've been waiting outside. Please hurry up and meet me.",
    assetFile: "assets/fakecall/fc_voice_mom.wav",
  },
  male_dad: {
    presetId: "dad",
    speaker: "Dad",
    gender: "Male",
    script: "Hello, I just reached the corner. Stay right where you are, I'm heading towards you now.",
    assetFile: "assets/fakecall/fc_voice_dad.wav",
  },
};

export class SoundService {
  private soundInstance: any = null;
  private voiceInstance: any = null;
  private isRinging: boolean = false;
  private isVoiceActive: boolean = false;
  private hasNativeAudio: boolean = false;

  constructor() {
    this.detectAudioDriver();
  }

  private detectAudioDriver() {
    // Primary driver: expo-audio (Expo SDK standard)
    try {
      const expoAudio = require("expo-audio");
      if (expoAudio?.createAudioPlayer) {
        this.hasNativeAudio = true;
        return;
      }
    } catch {}

    this.hasNativeAudio = false;
  }

  private async configureAudioMode(): Promise<void> {
    try {
      if (this.hasNativeAudio) {
        const expoAudio = require("expo-audio");
        const setAudioMode = expoAudio.setAudioModeAsync || expoAudio.AudioModule?.setAudioModeAsync;
        if (setAudioMode) {
          await setAudioMode({
            playsInSilentMode: true,
            interruptionMode: "doNotMix",
            shouldRouteThroughEarpiece: false,
          });
        }
      }
    } catch (err) {
      console.warn("[SoundService] Audio mode configuration warning:", err);
    }
  }

  /**
   * Play configured ringtone in an infinite loop until answered or declined.
   */
  public async playRingtone(ringtoneName: string = "Marimba"): Promise<void> {
    try {
      await this.stopRingtone();

      if (ringtoneName === "Silent") {
        this.isRinging = true;
        return;
      }

      const asset = RINGTONE_ASSETS[ringtoneName] || RINGTONE_ASSETS.Marimba;
      if (!asset) {
        console.warn(`[SoundService] Ringtone asset "${ringtoneName}" not found.`);
        return;
      }

      await this.configureAudioMode();

      if (this.hasNativeAudio) {
        const { createAudioPlayer } = require("expo-audio");
        const player = createAudioPlayer(asset);
        player.loop = true;
        player.play();
        this.soundInstance = player;
        this.isRinging = true;
      } else {
        console.log(`[SoundService] Ringtone "${ringtoneName}" simulated (no native driver).`);
        this.isRinging = true;
      }
    } catch (err) {
      console.warn(`[SoundService] Ringtone playback error (${ringtoneName}):`, err);
      this.isRinging = false;
    }
  }

  /**
   * Stop ringtone immediately and release audio hardware.
   */
  public async stopRingtone(): Promise<void> {
    const instance = this.soundInstance;
    this.soundInstance = null;
    this.isRinging = false;

    if (!instance) return;

    try {
      instance.pause?.();
      instance.remove?.();
    } catch (err) {
      console.warn("[SoundService] Ringtone cleanup error:", err);
    }
  }

  /**
   * Play conversation voice audio after the call is accepted.
   * Prioritizes human recorded audio clips. Does NOT use robotic TTS or synthetic beeps.
   */
  public async playVoice(callerName: string, sessionId?: string): Promise<void> {
    try {
      await this.stopVoice();

      let presetKey = "mom";
      const normalizedName = (callerName || "").trim().toLowerCase();
      if (/police|officer|cop|112/i.test(normalizedName)) {
        presetKey = "police";
      } else if (/boss|manager|sir|madam/i.test(normalizedName)) {
        presetKey = "boss";
      } else if (/dad|father|papa|nanna|daddy|brother/i.test(normalizedName)) {
        presetKey = "dad";
      } else if (/friend|buddy|bestie|pal/i.test(normalizedName)) {
        presetKey = "friend";
      } else {
        presetKey = "mom";
      }
      const spec = REQUIRED_HUMAN_VOICE_ASSETS[presetKey] || REQUIRED_HUMAN_VOICE_ASSETS.mom;

      console.log(`[SoundService] In-call conversation active for: "${callerName}" (${spec.speaker} - ${spec.gender} preset)`);
      console.log(`[SoundService] Dialogue script: "${spec.script}"`);

      const asset = VOICE_ASSETS[presetKey] || VOICE_ASSETS.mom;
      if (!asset) {
        console.warn(`[SoundService] Voice asset for preset "${presetKey}" not found.`);
        fakeCallLogger.logAudioFailed(callerName, `Voice asset for preset "${presetKey}" not found`, sessionId);
        return;
      }

      await this.configureAudioMode();

      if (this.hasNativeAudio) {
        const { createAudioPlayer } = require("expo-audio");
        console.log(`[SoundService] Initializing voice player with asset "${spec.assetFile}"`);
        const player = createAudioPlayer(asset);
        player.loop = true;
        player.play();
        this.voiceInstance = player;
        this.isVoiceActive = true;
        console.log(`[SoundService] Voice player successfully started for: "${callerName}"`);
        fakeCallLogger.logAudioStarted(callerName, sessionId, { preset: presetKey, driver: "expo-audio" });
      } else {
        console.log(`[SoundService] Voice playback simulated (no native driver) for: "${callerName}"`);
        this.isVoiceActive = true;
        fakeCallLogger.logAudioStarted(callerName, sessionId, { preset: presetKey, driver: "simulated" });
      }
    } catch (err) {
      console.warn("[SoundService] Voice playback error:", err);
      this.isVoiceActive = false;
      fakeCallLogger.logAudioFailed(callerName, err, sessionId);
    }
  }


  /**
   * Stop voice conversation immediately when call ends.
   */
  public async stopVoice(): Promise<void> {
    const instance = this.voiceInstance;
    this.voiceInstance = null;
    this.isVoiceActive = false;

    if (!instance) return;

    try {
      console.log("[SoundService] Stopping caller voice playback and releasing player");
      instance.pause?.();
      instance.remove?.();
    } catch (err) {
      console.warn("[SoundService] Voice cleanup error:", err);
    }
  }

  public getIsRinging(): boolean {
    return this.isRinging;
  }

  public getIsVoiceActive(): boolean {
    return this.isVoiceActive;
  }
}

export const soundService = new SoundService();
