"""Built-in national helpline directory (India). Static data: works without any user record."""
from typing import Dict, List

HELPLINES: List[Dict[str, str]] = [
    {"id": "112", "number": "112", "name": "Emergency Response (ERSS)", "description": "Single national emergency number", "category": "EMERGENCY"},
    {"id": "100", "number": "100", "name": "Police", "description": "Police control room", "category": "POLICE"},
    {"id": "101", "number": "101", "name": "Fire", "description": "Fire and rescue", "category": "FIRE"},
    {"id": "102", "number": "102", "name": "Ambulance (102)", "description": "Free ambulance for mothers and infants", "category": "AMBULANCE"},
    {"id": "108", "number": "108", "name": "Ambulance (108)", "description": "Emergency medical response", "category": "AMBULANCE"},
    {"id": "1091", "number": "1091", "name": "Women Helpline", "description": "24/7 women in distress, police-linked", "category": "WOMEN"},
    {"id": "181", "number": "181", "name": "Women in Distress", "description": "Counselling and rescue support for women", "category": "WOMEN"},
    {"id": "1098", "number": "1098", "name": "Childline", "description": "Help for children in need", "category": "CHILD"},
    {"id": "1930", "number": "1930", "name": "Cyber Crime Helpline", "description": "Report online fraud and harassment", "category": "CYBER"},
]
