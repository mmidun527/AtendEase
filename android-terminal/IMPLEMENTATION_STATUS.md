# Android terminal implementation status

## Phase 1 — Local face inference integration

- Connected CameraX ImageAnalysis to the existing OpenCV YuNet/SFace engine.
- Converts CameraX frames to upright BGR Mats before inference, matching the Python backend's OpenCV input convention.
- Runs local face detection and SFace feature extraction on-device, throttled to avoid processing every camera frame.
- Displays no-face, multiple-face, inference-error and embedding-ready states with inference duration.
- Verifies the output is a finite, normalized 128-dimensional SFace vector.
- This is a verification screen only: no employee matching, attendance punch or sync is enabled.

## Still required before Phase 1 can be signed off

1. Build the APK and test on the actual company Android phone.
2. Compare local detection/embedding output against the Python backend using identical sample frames and confirm model/runtime parity.
3. Measure warm-up time, average inference time, memory use and sustained camera stability.
4. Fix any orientation, colour-conversion or threshold differences found during testing.

## Remaining phases

1. Secure company/terminal login and device registration.
2. Download and verify tenant-specific employee templates/configuration.
3. Android Keystore encryption and Room-backed employee/punch persistence.
4. Local employee matching and IN/OUT decision logic consistent with backend attendance/session rules.
5. Idempotent authenticated sync API and server-side duplicate protection/reconciliation.

The Android app currently performs local face detection and embedding extraction, but it is not a production attendance terminal. Keep the existing web terminal in use until the remaining phases pass testing.
