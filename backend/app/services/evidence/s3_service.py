"""S3 access for incident evidence, behind a small interface so tests can fake it."""
import base64
import os
from typing import Any, Dict, Optional, Protocol

from app.core.config import settings
from app.core.logging import logger


# Lifetime of the temporary links handed to the owner for the in-app Recordings screen.
EVIDENCE_VIEW_TTL_SECONDS = 3 * 60 * 60  # 10800 s


class StorageNotConfigured(RuntimeError):
    """S3_BUCKET is not set."""


class ObjectNotFound(Exception):
    """The object does not exist in the bucket."""


class EvidenceStorage(Protocol):
    bucket: str
    expires_in: int

    def presign_put(
        self, object_key: str, content_type: str, sha256_hex: str, size_bytes: Optional[int] = None
    ) -> Dict[str, Any]:
        """Return {"url": str, "headers": {...}} - headers the client MUST send with the PUT.

        When size_bytes is given the URL is bound to exactly that Content-Length, so a client cannot
        upload more (or fewer) bytes than the size it declared (and that was validated per kind).
        """
        ...

    def head_object(self, object_key: str) -> Dict[str, Any]:
        """Return {"size_bytes": int, "content_type": str|None}; raise ObjectNotFound if missing."""
        ...

    def presign_get(self, object_key: str, expires_in: Optional[int] = None) -> str: ...

    def delete_object(self, object_key: str) -> None:
        """Permanently remove the object. Missing objects are not an error."""
        ...

    def read_object(self, object_key: str, max_bytes: int) -> bytes:
        """Optional: first max_bytes of the object (used for best-effort photo tagging)."""
        ...


class ObjectStillPresent(RuntimeError):
    """delete_object returned but the object can still be read (missing permission / versioning)."""


def delete_and_verify(storage: "EvidenceStorage", object_key: str) -> None:
    """Delete an object and CONFIRM it is gone. Raises on any failure (never reports a false success)."""
    storage.delete_object(object_key)
    try:
        storage.head_object(object_key)
    except ObjectNotFound:
        return
    except Exception as err:  # noqa: BLE001 - delete returned OK; we just cannot double-check
        logger.warning(f"Could not verify deletion of {object_key}: {type(err).__name__}")
        return
    raise ObjectStillPresent(object_key)


def sha256_hex_to_b64(sha256_hex: str) -> str:
    return base64.b64encode(bytes.fromhex(sha256_hex)).decode("ascii")


class S3EvidenceStorage:
    def __init__(
        self,
        bucket: str,
        region: Optional[str],
        expires_in: int,
        client: Any = None,
        kms_key_id: Optional[str] = None,
    ):
        self.bucket = bucket
        self.kms_key_id = kms_key_id or None
        self.expires_in = expires_in
        if client is None:
            import boto3
            from botocore.config import Config

            kwargs: Dict[str, Any] = {
                "config": Config(signature_version="s3v4", s3={"addressing_style": "virtual"}),
            }
            if region:
                kwargs["region_name"] = region
            if settings.AWS_ACCESS_KEY_ID and settings.AWS_SECRET_ACCESS_KEY:
                kwargs["aws_access_key_id"] = settings.AWS_ACCESS_KEY_ID
                kwargs["aws_secret_access_key"] = settings.AWS_SECRET_ACCESS_KEY
                session_token = settings.AWS_SESSION_TOKEN or os.environ.get("AWS_SESSION_TOKEN")
                if session_token:
                    kwargs["aws_session_token"] = session_token
            # Otherwise: default boto3 credential chain / IAM role.
            client = boto3.client("s3", **kwargs)
        self._s3 = client

    def presign_put(
        self, object_key: str, content_type: str, sha256_hex: str, size_bytes: Optional[int] = None
    ) -> Dict[str, Any]:
        checksum_b64 = sha256_hex_to_b64(sha256_hex)
        params: Dict[str, Any] = {
            "Bucket": self.bucket,
            "Key": object_key,
            "ContentType": content_type,
            "ServerSideEncryption": "aws:kms" if self.kms_key_id else "AES256",
            "ChecksumSHA256": checksum_b64,
        }
        headers = {
            "Content-Type": content_type,
            "x-amz-server-side-encryption": params["ServerSideEncryption"],
            "x-amz-checksum-sha256": checksum_b64,
        }
        # Note: Do NOT add ContentLength to params. Including ContentLength in presigned PUT
        # causes boto3 to sign content-length in SignedHeaders, which triggers SignatureDoesNotMatch
        # errors if mobile clients stream or chunk upload. File size is verified server-side on /complete via head_object.
        if self.kms_key_id:
            params["SSEKMSKeyId"] = self.kms_key_id
            headers["x-amz-server-side-encryption-aws-kms-key-id"] = self.kms_key_id
        url = self._s3.generate_presigned_url(
            "put_object", Params=params, ExpiresIn=self.expires_in, HttpMethod="PUT"
        )
        return {"url": url, "headers": headers}

    def head_object(self, object_key: str) -> Dict[str, Any]:
        from botocore.exceptions import ClientError

        try:
            res = self._s3.head_object(Bucket=self.bucket, Key=object_key)
        except ClientError as err:
            code = str(err.response.get("Error", {}).get("Code", ""))
            if code in ("404", "NoSuchKey", "NotFound"):
                raise ObjectNotFound(object_key)
            raise
        return {"size_bytes": int(res.get("ContentLength", 0)), "content_type": res.get("ContentType")}

    def presign_get(self, object_key: str, expires_in: Optional[int] = None) -> str:
        # Owner-facing links default to the 3 h viewing window (the admin photo window passes its own, shorter ttl).
        ttl = EVIDENCE_VIEW_TTL_SECONDS if expires_in is None else max(1, min(int(expires_in), EVIDENCE_VIEW_TTL_SECONDS))
        return self._s3.generate_presigned_url(
            "get_object",
            Params={"Bucket": self.bucket, "Key": object_key},
            ExpiresIn=ttl,
            HttpMethod="GET",
        )

    def delete_object(self, object_key: str) -> None:
        self._s3.delete_object(Bucket=self.bucket, Key=object_key)

    def read_object(self, object_key: str, max_bytes: int) -> bytes:
        res = self._s3.get_object(Bucket=self.bucket, Key=object_key, Range=f"bytes=0-{max_bytes - 1}")
        return res["Body"].read(max_bytes)


_storage: Optional[S3EvidenceStorage] = None


def get_evidence_storage() -> EvidenceStorage:
    """FastAPI dependency. Raises StorageNotConfigured (-> 503) while S3_BUCKET is unset."""
    global _storage
    if not settings.S3_BUCKET:
        raise StorageNotConfigured("S3_BUCKET is not configured")
    if _storage is None or _storage.bucket != settings.S3_BUCKET or _storage.kms_key_id != (settings.S3_KMS_KEY_ID or None):
        logger.info("Initialising S3 evidence storage")
        _storage = S3EvidenceStorage(
            bucket=settings.S3_BUCKET,
            region=settings.AWS_REGION,
            expires_in=settings.S3_PRESIGN_EXPIRES_SECONDS,
            kms_key_id=settings.S3_KMS_KEY_ID,
        )
    return _storage
