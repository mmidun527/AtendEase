# Phase 1 — Android local face inference

## Objective

Verify that the existing YuNet + SFace ONNX models can run from the Android camera pipeline without calling Render/FastAPI for face inference. This phase does not create attendance events.

## Implemented

- CameraX ImageAnalysis is connected to the front-camera stream.
- Camera frames are converted from the CameraX bitmap to an upright BGR OpenCV Mat.
- The existing LocalFaceEngine runs YuNet detection, SFace alignment and feature extraction.
- Output is validated as a finite, normalized 128-value embedding.
- Frame analysis is limited to two inferences per second and uses STRATEGY_KEEP_ONLY_LATEST.
- The test UI reports no face, multiple faces, inference failures, embedding readiness and elapsed inference time.

## Validation still required

The repository does not contain a physical Android runtime, so APK compilation and camera/model behavior must be confirmed by GitHub Actions and on the actual company phone.

### Device test

1. Build/install the debug APK and grant camera permission.
2. Test no face, one face, multiple faces and different face distances/lighting.
3. Run continuously for 10 minutes; note inference time, heat, memory pressure and camera stalls.
4. Repeat after force-closing and reopening the app, and in airplane mode. Local inference must still work.

### Python parity test

Use one identical image frame for both implementations. Python reference uses backend/app/face_service.py:
- embedding_for_image(image, detector, recognizer) for the normalized SFace vector.
- recognize(db, image_bytes) for employee identity and similarity against active templates.

Compare:
- YuNet face count and selected face.
- SFace vector dimensions and finite/normalized values.
- Cosine similarity between Android and Python embeddings for the same frame.
- Best employee and similarity score using the same active employee template set.

Do not approve the threshold for offline matching until same-frame parity is measured across several enrolled employees and lighting/pose conditions. The app currently does not download employee templates or perform employee matching; those are later phases.

## Safety boundary

This is an inference verification build only. It does not create, queue or upload punches. Continue using the existing production web terminal.
