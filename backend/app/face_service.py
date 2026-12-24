import json
import os
from functools import lru_cache
from pathlib import Path

import cv2
import numpy as np
from sqlalchemy.orm import Session
from . import models

BACKEND_DIR = Path(__file__).resolve().parents[1]
MODEL_DIR = Path(os.getenv("FACE_MODEL_DIR", str(BACKEND_DIR / "models")))
DETECTION_MODEL = MODEL_DIR / "face_detection_yunet_2023mar.onnx"
RECOGNITION_MODEL = MODEL_DIR / "face_recognition_sface_2021dec.onnx"
MODEL_VERSION = "yunet-2023mar+sface-2021dec"
SIMILARITY_THRESHOLD = float(os.getenv("FACE_SIMILARITY_THRESHOLD", "0.45"))

class FaceModelUnavailable(Exception):
    pass

class FaceProcessingError(Exception):
    pass

@lru_cache(maxsize=1)
def load_face_models():
    missing = [str(p) for p in (DETECTION_MODEL, RECOGNITION_MODEL) if not p.is_file()]
    if missing:
        raise FaceModelUnavailable(
            "Missing ONNX model file(s): " + ", ".join(missing) +
            ". See backend/models/README.md."
        )
    try:
        detector = cv2.FaceDetectorYN.create(
            str(DETECTION_MODEL), "", (320, 320), 0.8, 0.3, 5000
        )
        recognizer = cv2.FaceRecognizerSF.create(str(RECOGNITION_MODEL), "")
        return detector, recognizer
    except Exception as exc:
        raise FaceModelUnavailable(f"Could not load YuNet/SFace models: {exc}") from exc

def decode_image(content: bytes):
    if not content or len(content) > 5 * 1024 * 1024:
        raise FaceProcessingError("Image must be between 1 byte and 5 MB.")
    image = cv2.imdecode(np.frombuffer(content, np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        raise FaceProcessingError("Invalid image file.")
    h, w = image.shape[:2]
    if w < 160 or h < 160:
        raise FaceProcessingError("Image must be at least 160 x 160 pixels.")
    return image

def detect_face_count(content: bytes) -> int:
    """Return the number of faces in a frame without identifying or storing anyone."""
    detector, _ = load_face_models()
    image = decode_image(content)
    height, width = image.shape[:2]
    detector.setInputSize((width, height))
    _, faces = detector.detect(image)
    return 0 if faces is None else int(len(faces))


def embedding_for_image(image, detector, recognizer):
    h, w = image.shape[:2]
    detector.setInputSize((w, h))
    _, faces = detector.detect(image)
    if faces is None or len(faces) == 0:
        raise FaceProcessingError("No face detected. Retake the image.")
    if len(faces) > 1:
        raise FaceProcessingError("Multiple faces detected. Only one person should be in the frame.")
    try:
        aligned = recognizer.alignCrop(image, faces[0])
        feature = recognizer.feature(aligned)
    except Exception as exc:
        raise FaceProcessingError(f"Could not extract face features: {exc}") from exc
    vector = np.asarray(feature, dtype=np.float32).reshape(-1)
    norm = float(np.linalg.norm(vector))
    if not np.isfinite(norm) or norm < 1e-12:
        raise FaceProcessingError("Invalid face feature vector.")
    return vector / norm

def build_template(db: Session, employee: models.Employee, private_dir: Path):
    detector, recognizer = load_face_models()
    images = db.query(models.FaceEnrollmentImage).filter(
        models.FaceEnrollmentImage.employee_id == employee.id
    ).order_by(models.FaceEnrollmentImage.id).all()
    if len(images) < 5:
        raise FaceProcessingError(f"At least 5 enrollment photos are required; found {len(images)}.")

    vectors = []
    errors = []
    for item in images:
        path = private_dir / item.stored_filename
        if not path.is_file():
            errors.append(f"Stored image {item.id} is missing.")
            continue
        image = cv2.imread(str(path))
        if image is None:
            errors.append(f"Stored image {item.id} could not be opened.")
            continue
        try:
            vectors.append(embedding_for_image(image, detector, recognizer))
        except FaceProcessingError as exc:
            errors.append(f"Image {item.id}: {exc}")

    if errors:
        raise FaceProcessingError("Enrollment check failed: " + " ".join(errors[:5]))
    if len(vectors) < 5:
        raise FaceProcessingError("Five valid face images are required.")

    template = np.mean(np.vstack(vectors), axis=0)
    norm = float(np.linalg.norm(template))
    if norm < 1e-12:
        raise FaceProcessingError("Could not create a stable face template.")
    template = template / norm

    old = db.query(models.FaceTemplate).filter(
        models.FaceTemplate.employee_id == employee.id
    ).all()
    for row in old:
        db.delete(row)
    db.add(models.FaceTemplate(
        employee_id=employee.id,
        embedding_json=json.dumps(template.tolist()),
        model_version=MODEL_VERSION,
    ))
    db.commit()
    return len(vectors)

def recognize(db: Session, content: bytes, company_id: int | None = None):
    detector, recognizer = load_face_models()
    image = decode_image(content)
    probe = embedding_for_image(image, detector, recognizer)
    candidates_query = db.query(models.FaceTemplate, models.Employee).join(
        models.Employee, models.FaceTemplate.employee_id == models.Employee.id
    ).filter(
        models.Employee.is_active.is_(True),
        models.FaceTemplate.model_version == MODEL_VERSION
    )
    if company_id is not None:
        candidates_query = candidates_query.filter(models.Employee.company_id == company_id)
    candidates = candidates_query.all()
    if not candidates:
        raise FaceProcessingError("No active employee face templates are registered.")

    best_employee, best_score = None, -1.0
    for record, employee in candidates:
        try:
            vector = np.asarray(json.loads(record.embedding_json), dtype=np.float32).reshape(-1)
        except Exception:
            continue
        if vector.shape != probe.shape:
            continue
        score = float(np.dot(probe, vector) / max(
            float(np.linalg.norm(probe) * np.linalg.norm(vector)), 1e-12
        ))
        if score > best_score:
            best_employee, best_score = employee, score

    if best_employee is None:
        raise FaceProcessingError("No compatible face templates were found.")

    matched = best_score >= SIMILARITY_THRESHOLD
    return {
        "matched": matched,
        "employee_id": best_employee.id if matched else None,
        "employee_code": best_employee.employee_code if matched else None,
        "full_name": best_employee.full_name if matched else None,
        "similarity": round(best_score, 4),
        "threshold": SIMILARITY_THRESHOLD,
        "model_version": MODEL_VERSION,
    }
