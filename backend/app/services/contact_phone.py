"""E.164 phone validation / normalisation for emergency contacts (India, +91, is the default region)."""
import re
from typing import Optional

DEFAULT_COUNTRY_CODE = "91"
_E164 = re.compile(r"^\+[1-9]\d{7,14}$")
_IN_MOBILE = re.compile(r"^[6-9]\d{9}$")


class InvalidPhone(ValueError):
    pass


def normalize_phone_e164(raw: Optional[str]) -> str:
    """Return the number as +<country><digits>, or raise InvalidPhone with a user-facing message.

    Accepts spaces, dashes, dots and brackets. A bare 10-digit number (optionally with a leading 0 or
    91) is treated as Indian. Anything else must carry its own +country code or 00 prefix.
    """
    text = (raw or "").strip()
    if not text:
        raise InvalidPhone("Phone number is required")
    if re.search(r"[^\d\s\-\.\(\)\+]", text):
        raise InvalidPhone("Phone number can only contain digits, spaces and an optional leading +")
    if "+" in text[1:] or text.count("+") > 1:
        raise InvalidPhone("Phone number is not valid")
    digits = re.sub(r"\D", "", text)
    if text.startswith("+"):
        number = f"+{digits}"
    elif text.startswith("00"):
        number = f"+{digits[2:]}"
    elif len(digits) == 10:
        number = f"+{DEFAULT_COUNTRY_CODE}{digits}"
    elif len(digits) == 11 and digits.startswith("0"):
        number = f"+{DEFAULT_COUNTRY_CODE}{digits[1:]}"
    elif len(digits) == 12 and digits.startswith(DEFAULT_COUNTRY_CODE):
        number = f"+{digits}"
    else:
        raise InvalidPhone("Enter a 10-digit mobile number or include the country code, e.g. +91 98765 43210")
    if not _E164.match(number):
        raise InvalidPhone("Phone number is not valid")
    if number.startswith(f"+{DEFAULT_COUNTRY_CODE}") and not _IN_MOBILE.match(number[3:]):
        raise InvalidPhone("Indian mobile numbers are 10 digits and start with 6, 7, 8 or 9")
    return number


def phone_key(raw: Optional[str]) -> str:
    """Comparison key for duplicate detection; tolerant of legacy, un-normalised stored values."""
    try:
        return normalize_phone_e164(raw)
    except InvalidPhone:
        return re.sub(r"\D", "", raw or "")
