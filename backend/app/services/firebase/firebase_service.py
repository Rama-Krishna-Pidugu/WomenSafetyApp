from typing import Dict, Any, List, Optional
from app.core.firebase import get_firebase_app, HAS_FIREBASE
from app.core.logging import logger
from app.utils.masking import mask_token

if HAS_FIREBASE:
    from firebase_admin import messaging
else:
    messaging = None

# Only these mean the registration token itself is dead and may be deactivated. INVALID_ARGUMENT is
# deliberately NOT here: it usually means a malformed payload (oversized data, bad field), which is
# the same for every recipient - treating it as a dead token would deactivate every device.
MOCK_PREFIX = "mock-msg-id-"
INVALID_TOKEN_ERROR_CODES = {"UNREGISTERED", "NOT_FOUND"}
INVALID_TOKEN_ERROR_NAMES = {"UnregisteredError", "NotFoundError"}

# Android notification channels that actually exist in the app (frontend creates "default" with MAX
# importance when the push token is registered, and "sos-alerts" on SOS). Anything else makes
# Android silently fall back to a low-priority channel, so every server channel id is mapped here.
CHANNEL_DEFAULT = "default"
CHANNEL_SOS = "sos-alerts"
_KNOWN_CHANNELS = {CHANNEL_DEFAULT, CHANNEL_SOS}


def resolve_channel_id(channel_id: Optional[str]) -> str:
    """Map legacy server-side ids (sos_channel, safety_circle_channel, ...) to a channel the app creates.
    "default" is registered on every device at sign-in (MAX importance => heads-up), so it is the
    fallback for everything that is not explicitly the SOS channel."""
    return channel_id if channel_id in _KNOWN_CHANNELS else CHANNEL_DEFAULT


def is_invalid_token_error(exc: Exception) -> bool:
    code = getattr(exc, "code", None)
    if code in INVALID_TOKEN_ERROR_CODES:
        return True
    return type(exc).__name__ in INVALID_TOKEN_ERROR_NAMES


class FirebaseService:
    def __init__(self):
        self.app = get_firebase_app()

    @property
    def is_mock(self) -> bool:
        """True when Firebase is not configured: nothing is actually delivered."""
        return not self.app or not messaging

    def send_fcm_message(
        self,
        token: str,
        title: str,
        body: str,
        data: Optional[Dict[str, Any]] = None,
        channel_id: str = CHANNEL_SOS,
        priority: str = "high",
        ttl: Optional[int] = 3600
    ) -> Optional[str]:
        if not self.app or not messaging:
            logger.warning(f"[Dev Mock FCM] NOT delivered (Firebase not configured) to token '{mask_token(token)}'")
            return f"{MOCK_PREFIX}{title[:10]}"

        str_data = {str(k): str(v) for k, v in (data or {}).items()}
        android_config = messaging.AndroidConfig(
            priority="high" if priority.lower() == "high" else "normal",
            ttl=ttl,
            notification=messaging.AndroidNotification(
                channel_id=resolve_channel_id(channel_id),
                sound="default",
                priority="max" if priority.lower() == "high" else "default"
            )
        )

        message = messaging.Message(
            token=token,
            notification=messaging.Notification(title=title, body=body),
            data=str_data,
            android=android_config
        )

        try:
            response = messaging.send(message)
            logger.info(f"Firebase FCM message dispatched successfully. Response ID: {response}")
            return response
        except Exception as e:
            logger.error(f"Error dispatching FCM message to token '{mask_token(token)}': {e}")
            raise e

    def send_multicast_message(
        self,
        tokens: List[str],
        title: str,
        body: str,
        data: Optional[Dict[str, Any]] = None,
        channel_id: str = CHANNEL_SOS,
        priority: str = "high",
        ttl: Optional[int] = 3600
    ) -> Dict[str, Any]:
        """Returns {"message_ids": [...], "invalid_tokens": [...]}."""
        if not tokens:
            return {"message_ids": [], "invalid_tokens": []}

        if not self.app or not messaging:
            logger.warning(f"[Dev Mock FCM] multicast to {len(tokens)} tokens NOT delivered (Firebase not configured)")
            return {"message_ids": [], "invalid_tokens": [], "mock": True}

        str_data = {str(k): str(v) for k, v in (data or {}).items()}
        android_config = messaging.AndroidConfig(
            priority="high" if priority.lower() == "high" else "normal",
            ttl=ttl,
            notification=messaging.AndroidNotification(
                channel_id=resolve_channel_id(channel_id),
                sound="default",
                priority="max" if priority.lower() == "high" else "default"
            )
        )

        message = messaging.MulticastMessage(
            tokens=tokens,
            notification=messaging.Notification(title=title, body=body),
            data=str_data,
            android=android_config
        )

        try:
            batch_response = messaging.send_each_for_multicast(message)
            logger.info(
                f"Firebase Multicast sent to {len(tokens)} tokens. "
                f"Successes: {batch_response.success_count}, Failures: {batch_response.failure_count}"
            )
            message_ids = []
            invalid_tokens = []
            for token, result in zip(tokens, batch_response.responses):
                if result.success:
                    message_ids.append(result.message_id)
                elif result.exception is not None and is_invalid_token_error(result.exception):
                    logger.warning(f"FCM token '{mask_token(token)}' is invalid: {result.exception}")
                    invalid_tokens.append(token)
            return {"message_ids": message_ids, "invalid_tokens": invalid_tokens}
        except Exception as e:
            logger.error(f"Error sending Firebase Multicast message: {e}")
            raise e
