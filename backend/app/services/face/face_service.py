
from __future__ import annotations

from pathlib import Path
from typing import Any

import cv2
import numpy as np


class FaceQualityError(ValueError):
    """The uploaded face image could not be used for matching."""
# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------

BASE_DIR = Path(__file__).resolve().parents[3]

FACE_MODEL_DIR = BASE_DIR / "models" / "face"

SFACE_MODEL_PATH = (
    FACE_MODEL_DIR / "face_recognition_sface_2021dec_int8.onnx"
)

YUNET_MODEL_PATH = (
    FACE_MODEL_DIR / "face_detection_yunet_2023mar.onnx"
)

FACE_MATCH_THRESHOLD = 0.40


class FaceService:
    """
    Face detection, SFace embedding generation and face verification.

    Pipeline:

        image
          ↓
        YuNet face detection
          ↓
        SFace alignCrop()
          ↓
        SFace feature()
          ↓
        L2-normalized embedding
          ↓
        cosine similarity
    """

    def __init__(self) -> None:
        if not SFACE_MODEL_PATH.exists():
            raise FileNotFoundError(
                f"SFace model not found at: {SFACE_MODEL_PATH}"
            )

        if not YUNET_MODEL_PATH.exists():
            raise FileNotFoundError(
                f"YuNet model not found at: {YUNET_MODEL_PATH}"
            )

        # YuNet face detector
        self.detector = cv2.FaceDetectorYN.create(
            str(YUNET_MODEL_PATH),
            "",
            (320, 320),
            0.5,
            0.3,
            5000,
        )

        # OpenCV's native SFace recognizer
        self.recognizer = cv2.FaceRecognizerSF.create(
            str(SFACE_MODEL_PATH),
            "",
        )

        print("[FaceService] YuNet loaded")
        print("[FaceService] SFace loaded")

    # -----------------------------------------------------------------------
    # Image decoding
    # -----------------------------------------------------------------------

    @staticmethod
    def _decode_image(image_bytes: bytes) -> np.ndarray:
        if not image_bytes:
            raise ValueError("Uploaded image is empty.")

        array = np.frombuffer(
            image_bytes,
            dtype=np.uint8,
        )

        image = cv2.imdecode(
            array,
            cv2.IMREAD_COLOR,
        )

        if image is None:
            raise ValueError(
                "Unable to decode uploaded image."
            )

        return image

    # -----------------------------------------------------------------------
    # Face detection
    # -----------------------------------------------------------------------

    def _detect_face(
        self,
        image: np.ndarray,
    ) -> np.ndarray:
        height, width = image.shape[:2]

        self.detector.setInputSize(
            (width, height)
        )

        _, faces = self.detector.detect(image)

        if faces is None or len(faces) == 0:
            raise ValueError(
                "No face detected in the uploaded image."
            )

        # Select the largest detected face.
        #
        # YuNet returns:
        # [x, y, width, height, landmarks..., score]
        best_face = max(
            faces,
            key=lambda face: float(
                face[2] * face[3]
            ),
        )

        return best_face

    # -----------------------------------------------------------------------
    # Embedding generation
    # -----------------------------------------------------------------------

    def get_embedding(
        self,
        image_bytes: bytes,
        strict: bool = False,
    ) -> list[float]:
        """
        Generate an SFace embedding from an uploaded image.

        Uses OpenCV's YuNet detection and SFace alignment pipeline.
        No special strict mode or additional image-quality gate is applied.
        """

        image = self._decode_image(image_bytes)

        face = self._detect_face(image)

        # Align the detected face using SFace.
        aligned_face = self.recognizer.alignCrop(
            image,
            face,
        )

        feature = self.recognizer.feature(
            aligned_face,
        )

        embedding = np.asarray(
            feature,
            dtype=np.float32,
        ).flatten()

        if embedding.size == 0:
            raise ValueError(
                "SFace returned an empty embedding."
            )

        # Normalize the embedding for stable cosine similarity.
        norm = np.linalg.norm(embedding)

        if norm == 0:
            raise ValueError(
                "Invalid face embedding."
            )

        embedding = embedding / norm

        return embedding.astype(
            np.float32
        ).tolist()

    # -----------------------------------------------------------------------
    # Similarity
    # -----------------------------------------------------------------------

    @staticmethod
    def cosine_similarity(
        embedding_a: list[float],
        embedding_b: list[float],
    ) -> float:
        a = np.asarray(
            embedding_a,
            dtype=np.float32,
        ).flatten()

        b = np.asarray(
            embedding_b,
            dtype=np.float32,
        ).flatten()

        if a.size == 0 or b.size == 0:
            raise ValueError(
                "Face embedding cannot be empty."
            )

        if a.size != b.size:
            raise ValueError(
                f"Embedding dimensions do not match: "
                f"{a.size} != {b.size}"
            )

        a_norm = np.linalg.norm(a)
        b_norm = np.linalg.norm(b)

        if a_norm == 0 or b_norm == 0:
            raise ValueError(
                "Cannot compare zero-length embeddings."
            )

        return float(
            np.dot(a, b) / (a_norm * b_norm)
        )

    # -----------------------------------------------------------------------
    # Verification
    # -----------------------------------------------------------------------

    def verify(
        self,
        probe_embedding: list[float],
        registered_embedding: list[float],
        threshold: float = FACE_MATCH_THRESHOLD,
    ) -> dict[str, Any]:
        """
        Compare a captured face embedding against a registered embedding.
        """

        similarity = self.cosine_similarity(
            probe_embedding,
            registered_embedding,
        )

        verified = similarity >= threshold

        return {
            "verified": verified,
            "similarity": similarity,
            "threshold": threshold,
        }


face_service = FaceService()
