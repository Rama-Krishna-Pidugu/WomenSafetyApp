"""Server-side SMS (fallback path for SOS). The phone's own SMS (SmsManager) stays the primary route.

Provider selection (env / .env):
  SMS_PROVIDER=sns   -> AWS SNS Publish (transactional). Needs credentials: AWS_ACCESS_KEY_ID +
                        AWS_SECRET_ACCESS_KEY, or an IAM role / default boto3 chain. Optional:
                        AWS_REGION (or SMS_AWS_REGION), SMS_SENDER_ID.
  anything else/unset -> disabled: nothing is sent, every result has delivered=False.

``delivered`` means the provider ACCEPTED the message (SNS returned a MessageId). It is never set
without that. Phone numbers are never logged in full.
"""
import os
import re
from typing import Any, Dict, List, Optional

from app.core.config import settings
from app.core.logging import logger

_E164 = re.compile(r"^\+[1-9]\d{6,14}$")
MAX_SMS_CHARS = 640


def _cfg(name: str) -> Optional[str]:
    value = os.environ.get(name)
    if value:
        return value
    try:
        from dotenv import dotenv_values

        return (dotenv_values(".env").get(name)) or None
    except Exception:  # noqa: BLE001
        return None


def provider() -> str:
    return (_cfg("SMS_PROVIDER") or "").strip().lower()


def _has_credentials() -> bool:
    if settings.AWS_ACCESS_KEY_ID and settings.AWS_SECRET_ACCESS_KEY:
        return True
    try:
        import boto3

        return boto3.Session().get_credentials() is not None
    except Exception:  # noqa: BLE001
        return False


def is_enabled() -> bool:
    return provider() == "sns" and _has_credentials()


def status() -> Dict[str, Any]:
    p = provider()
    if p != "sns":
        return {"enabled": False, "provider": None, "reason": "SMS_PROVIDER is not set to 'sns'"}
    if not _has_credentials():
        return {"enabled": False, "provider": "sns", "reason": "no AWS credentials available"}
    return {"enabled": True, "provider": "sns", "reason": None}


def normalize_phone(raw: Optional[str], default_country_code: str = "+91") -> Optional[str]:
    """Best-effort E.164. 10-digit numbers get ``default_country_code`` (SMS_DEFAULT_COUNTRY_CODE)."""
    if not raw:
        return None
    digits = re.sub(r"[^\d+]", "", raw.strip())
    if digits.startswith("00"):
        digits = "+" + digits[2:]
    if not digits.startswith("+"):
        digits = (_cfg("SMS_DEFAULT_COUNTRY_CODE") or default_country_code) + digits.lstrip("0")
    return digits if _E164.match(digits) else None


def _mask(phone: str) -> str:
    return f"{phone[:3]}******{phone[-2:]}" if len(phone) > 6 else "***"


def _client():
    import boto3

    kwargs: Dict[str, Any] = {}
    region = _cfg("SMS_AWS_REGION") or settings.AWS_REGION
    if region:
        kwargs["region_name"] = region
    if settings.AWS_ACCESS_KEY_ID and settings.AWS_SECRET_ACCESS_KEY:
        kwargs["aws_access_key_id"] = settings.AWS_ACCESS_KEY_ID
        kwargs["aws_secret_access_key"] = settings.AWS_SECRET_ACCESS_KEY
    return boto3.client("sns", **kwargs)


def send_sms(to: str, body: str, client: Any = None) -> Dict[str, Any]:
    """Send one SMS. Never raises. Returns {to, delivered, provider, message_id, reason}."""
    result: Dict[str, Any] = {"to": to, "delivered": False, "provider": None, "message_id": None, "reason": None}
    phone = normalize_phone(to)
    if not phone:
        result["reason"] = "invalid phone number"
        return result
    text = (body or "").strip()[:MAX_SMS_CHARS]
    if not text:
        result["reason"] = "empty message"
        return result

    state = status()
    if client is None and not state["enabled"]:
        logger.warning(f"[SMS disabled] not sent to {_mask(phone)}: {state['reason']}")
        result["reason"] = f"sms provider not configured: {state['reason']}"
        return result

    result["provider"] = "sns"
    try:
        sns = client or _client()
        attrs: Dict[str, Any] = {
            "AWS.SNS.SMS.SMSType": {"DataType": "String", "StringValue": "Transactional"},
        }
        sender = _cfg("SMS_SENDER_ID")
        if sender:
            attrs["AWS.SNS.SMS.SenderID"] = {"DataType": "String", "StringValue": sender[:11]}
        resp = sns.publish(PhoneNumber=phone, Message=text, MessageAttributes=attrs)
        message_id = (resp or {}).get("MessageId")
        if not message_id:
            result["reason"] = "provider returned no message id"
            return result
        result["delivered"] = True
        result["message_id"] = message_id
        return result
    except Exception as err:  # noqa: BLE001
        logger.error(f"[SMS] SNS publish to {_mask(phone)} failed: {type(err).__name__}")
        result["reason"] = f"provider error: {type(err).__name__}"
        return result


def send_sms_many(numbers: List[str], body: str, client: Any = None) -> List[Dict[str, Any]]:
    seen, out = set(), []
    for n in numbers:
        key = normalize_phone(n) or n
        if key in seen:
            continue
        seen.add(key)
        out.append(send_sms(n, body, client=client))
    return out
