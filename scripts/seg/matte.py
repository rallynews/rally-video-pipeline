#!/usr/bin/env python3
"""The editor's cut-out, frame by frame (Carousel: "My video").

    matte.py <selfie_segmenter.tflite> <width> <height> <fps>
        stdin:  raw RGB24 frames, width × height
        stdout: raw 8-bit masks (255 = the person), one per frame

Google's MediaPipe selfie segmenter on the CPU, in video mode. The mask is
smoothed over time (so the edge doesn't shimmer) and given a soft but firm
edge; ffmpeg feathers it and lays the person over the video
(src/reels/own-video.js). Frames go through pipes, never through Python
video libraries, so there is nothing here to break between versions.
"""
import sys

import numpy as np


def main():
    if len(sys.argv) != 5:
        sys.exit("usage: matte.py <model.tflite> <width> <height> <fps>")
    model, w, h, fps = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), float(sys.argv[4])

    import mediapipe as mp
    from mediapipe.tasks import python as mpt
    from mediapipe.tasks.python import vision

    seg = vision.ImageSegmenter.create_from_options(vision.ImageSegmenterOptions(
        base_options=mpt.BaseOptions(model_asset_path=model),
        running_mode=vision.RunningMode.VIDEO,
        output_confidence_masks=True,
        output_category_mask=False,
    ))
    size = w * h * 3
    src = sys.stdin.buffer
    out = sys.stdout.buffer
    prev = None
    n = 0
    while True:
        buf = src.read(size)
        if len(buf) < size:
            break
        frame = np.frombuffer(buf, dtype=np.uint8).reshape(h, w, 3)
        res = seg.segment_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(frame)),
                                    int(n * 1000 / fps))
        masks = res.confidence_masks
        # The selfie model has one output (the person); a multiclass one has
        # background first.
        m = masks[0].numpy_view() if len(masks) == 1 else 1.0 - masks[0].numpy_view()
        m = np.asarray(m, dtype=np.float32).reshape(h, w)
        # Smoothed over time: steady edges, still quick to follow a move.
        prev = m if prev is None else 0.55 * m + 0.45 * prev
        # A firm edge: unsure pixels pushed towards in or out.
        a = np.clip((prev - 0.3) / 0.4, 0.0, 1.0)
        out.write((a * 255.0 + 0.5).astype(np.uint8).tobytes())
        n += 1
    out.flush()
    seg.close()
    sys.stderr.write(f"matted {n} frames\n")


if __name__ == "__main__":
    main()
