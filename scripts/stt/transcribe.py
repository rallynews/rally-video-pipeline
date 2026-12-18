#!/usr/bin/env python3
"""Word timings for an editor's own recording (Carousel: "My recording").

    transcribe.py <audio-16k-mono.wav> <out.json> [prompt.txt]

Runs faster-whisper on the CPU and writes
    {"language": "en", "duration": 71.3,
     "words": [{"w": " Here", "s": 0.42, "e": 0.61, "p": 0.98}, ...]}

The script the editor was reading goes in as the initial prompt, so names and
spellings lean towards what was written. The model is REELS_STT_MODEL
(default small.en), fetched from Hugging Face on first use and cached.
"""
import json
import os
import sys


def main():
    if len(sys.argv) < 3:
        sys.exit("usage: transcribe.py <audio> <out.json> [prompt.txt]")
    audio, out = sys.argv[1], sys.argv[2]
    prompt = None
    if len(sys.argv) > 3 and os.path.exists(sys.argv[3]):
        with open(sys.argv[3], encoding="utf-8") as f:
            # Whisper reads at most ~224 prompt tokens; keep the start.
            prompt = " ".join(f.read().split()[:150]) or None

    import wave

    import numpy as np
    from faster_whisper import WhisperModel

    # The pipeline hands over 16 kHz mono 16-bit WAV (own-voice.js), read
    # here directly: faster-whisper's own decoder (PyAV) breaks between
    # versions, and there's nothing for it to decode.
    with wave.open(audio, "rb") as w:
        if w.getframerate() != 16000 or w.getnchannels() != 1 or w.getsampwidth() != 2:
            sys.exit("expected 16 kHz mono 16-bit WAV")
        samples = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0

    name = os.environ.get("REELS_STT_MODEL") or "small.en"
    threads = os.cpu_count() or 2
    model = WhisperModel(name, device="cpu", compute_type="int8", cpu_threads=threads)
    segments, info = model.transcribe(
        samples,
        language="en",
        beam_size=5,
        word_timestamps=True,
        initial_prompt=prompt,
        condition_on_previous_text=False,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 300},
    )
    words = []
    for seg in segments:
        for w in seg.words or []:
            words.append({"w": w.word, "s": round(w.start, 3), "e": round(w.end, 3),
                          "p": round(getattr(w, "probability", 1.0) or 0, 3)})
    with open(out, "w", encoding="utf-8") as f:
        json.dump({"language": info.language, "duration": round(info.duration, 3),
                   "model": name, "words": words}, f)
    print(f"transcribed {len(words)} words from {info.duration:.1f}s with {name}")


if __name__ == "__main__":
    main()
