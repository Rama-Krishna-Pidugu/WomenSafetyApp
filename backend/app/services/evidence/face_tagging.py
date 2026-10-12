"""Best-effort face counting for uploaded photos (YuNet via OpenCV). Never raises; nothing is stored."""
from typing import Any, Optional

from app.core.logging import logger

MAX_TAG_BYTES = 8 * 1024 * 1024  # skip tagging for anything larger
_MAX_DIM = 1024
_MODEL_NAME = "face_detection_yunet_2023mar.onnx"

_detector: Any = None
_unavailable = False


def _load_detector() -> Any:
    global _detector, _unavailable
    if _detector is not None or _unavailable:
        return _detector
    try:
        import cv2  # noqa: F401
        from pathlib import Path

        model = Path(__file__).resolve().parents[3] / "models" / "face" / _MODEL_NAME
        if not model.exists():
            _unavailable = True
            return None
        _detector = cv2.FaceDetectorYN.create(str(model), "", (320, 320), 0.6, 0.3, 5000)
    except Exception as err:  # noqa: BLE001
        logger.info(f"Evidence face tagging unavailable: {type(err).__name__}")
        _unavailable = True
        _detector = None
    return _detector


def count_faces(data: Optional[bytes]) -> Optional[int]:
    """Number of faces in the image bytes, or None when it could not be determined."""
    if not data or len(data) > MAX_TAG_BYTES:
        return None
    try:
        import cv2
        import numpy as np

        detector = _load_detector()
        if detector is None:
            return None
        image = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            return None
        h, w = image.shape[:2]
        if max(h, w) > _MAX_DIM:
            scale = _MAX_DIM / float(max(h, w))
            image = cv2.resize(image, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA)
            h, w = image.shape[:2]
        detector.setInputSize((w, h))
        _, faces = detector.detect(image)
        return 0 if faces is None else int(len(faces))
    except Exception as err:  # noqa: BLE001
        logger.info(f"Evidence face count failed: {type(err).__name__}")
        return None
