import os
import sys

# Tests must never report to the real Sentry project (backend/.env carries the production DSN).
os.environ["SENTRY_DSN"] = ""

# Test modules import the shared `fake_supabase` helper by bare name.
sys.path.insert(0, os.path.dirname(__file__))
