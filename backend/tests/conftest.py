import os

# Tests deliberately raise errors (e.g. "boom", "db password=hunter2") to verify
# error handling. Never ship those to the real Sentry project; env vars take
# precedence over backend/.env, so this must run before `app` is imported.
os.environ["SENTRY_DSN"] = ""
