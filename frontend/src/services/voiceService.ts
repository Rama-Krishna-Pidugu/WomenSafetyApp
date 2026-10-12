/**
 * Service handling voice playback after a fake call is answered.
 * Supports male/female human voice recording presets.
 * Does not use robotic TTS or synthetic alarms.
 */
import { soundService } from "./soundService";

export class VoiceService {
  private isPlaying: boolean = false;

  public async playVoice(
    voiceGender: 'Male' | 'Female',
    customUri?: string,
  ): Promise<void> {
    await this.stopVoice();
    this.isPlaying = true;
    await soundService.playVoice(voiceGender === 'Male' ? 'Dad' : 'Mom');
  }

  public async stopVoice(): Promise<void> {
    if (!this.isPlaying) return;
    this.isPlaying = false;
    await soundService.stopVoice();
  }

  public getIsPlaying(): boolean {
    return this.isPlaying;
  }
}

export const voiceService = new VoiceService();
