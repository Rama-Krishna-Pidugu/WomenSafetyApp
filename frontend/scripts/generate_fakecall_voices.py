"""
Generates PLACEHOLDER fake-call voice clips (no real speech): syllable-like voiced bursts with
a per-caller pitch, written to assets/fakecall/fc_voice_<preset>.wav. Replace the files with real
recordings of the same name (mono WAV/OGG) and rebuild; no code change is needed.
Stdlib only: python scripts/generate_fakecall_voices.py
"""
import math
import os
import random
import struct
import wave

RATE = 8000
OUT = os.path.join(os.path.dirname(__file__), "..", "assets", "fakecall")

# preset -> (base pitch Hz, syllable pattern in ms, seed)
PRESETS = {
    "mom": (210, [220, 180, 260, 200, 320, 180, 240], 1),
    "dad": (110, [260, 220, 300, 240, 280, 200], 2),
    "police": (130, [300, 240, 200, 300, 220, 260, 320], 3),
    "boss": (150, [200, 200, 240, 180, 200, 300], 4),
    "friend": (180, [180, 160, 200, 220, 160, 260, 200, 180], 5),
}


def syllable(f0, ms, rng):
    n = int(RATE * ms / 1000)
    f1 = rng.choice([500, 650, 800])  # crude vowel formant
    out = []
    phase = 0.0
    for i in range(n):
        t = i / n
        pitch = f0 * (1.0 + 0.12 * math.sin(math.pi * t) - 0.05 * t)
        phase += 2 * math.pi * pitch / RATE
        s = 0.0
        for h in range(1, 12):
            hz = pitch * h
            gain = math.exp(-((hz - f1) ** 2) / (2 * 220.0 ** 2)) + 0.12 / h
            s += gain * math.sin(h * phase)
        env = math.sin(math.pi * t) ** 0.6
        out.append(s * env * 0.18)
    return out


def build(f0, pattern, seed):
    rng = random.Random(seed)
    samples = []
    for ms in pattern:
        samples += syllable(f0, ms, rng)
        samples += [0.0] * int(RATE * rng.choice([60, 90, 140]) / 1000)
    samples += [0.0] * int(RATE * 0.5)
    return samples


def main():
    os.makedirs(OUT, exist_ok=True)
    for name, (f0, pattern, seed) in PRESETS.items():
        data = build(f0, pattern, seed)
        peak = max(1e-6, max(abs(x) for x in data))
        path = os.path.join(OUT, f"fc_voice_{name}.wav")
        with wave.open(path, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(RATE)
            w.writeframes(b"".join(struct.pack("<h", int(x / peak * 22000)) for x in data))
        print(path, len(data) / RATE, "s")


if __name__ == "__main__":
    main()
