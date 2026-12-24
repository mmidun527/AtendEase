"""Generate VAPID credentials for AtendEase Web Push.

Run from the backend directory:
    python generate_vapid_keys.py

Store the printed values as Render environment variables. Never commit the
private key or share it with frontend code.
"""
import base64
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

private_key = ec.generate_private_key(ec.SECP256R1())
private_pem = private_key.private_bytes(
    encoding=serialization.Encoding.PEM,
    format=serialization.PrivateFormat.PKCS8,
    encryption_algorithm=serialization.NoEncryption(),
).decode("utf-8")
public_bytes = private_key.public_key().public_bytes(
    encoding=serialization.Encoding.X962,
    format=serialization.PublicFormat.UncompressedPoint,
)
public_key = base64.urlsafe_b64encode(public_bytes).rstrip(b"=").decode("ascii")

print("ATTENDEASE_VAPID_PUBLIC_KEY=" + public_key)
print("ATTENDEASE_VAPID_PRIVATE_KEY=" + private_pem.replace("\n", "\\n"))
print("ATTENDEASE_VAPID_SUBJECT=mailto:support@attendease.com")
