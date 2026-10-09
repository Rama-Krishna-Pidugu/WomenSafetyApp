# Journey watchdog Lambda

A second Lambda function, built from the **same container image** as the API, that runs once a minute and
alerts the Safety Circle when an active journey went silent (no ping for `watchdog_no_contact_min`, default 5)
or is overdue (now > `planned_eta_at` + `watchdog_overdue_min`, default 10), and expires journeys older than 24 h.
It is idempotent (each stage is claimed atomically in `journeys.watchdog_stage`), so an overlapping or repeated
run never alerts contacts twice. Code: `backend/app/workers/journey_watchdog.py`, handler
`backend/app/workers/watchdog_lambda.py::handler`.

Prerequisite: apply `database/schema/0009_journeys_logs.sql` to Supabase.

## 1. Build and push the image (same image as the API)

```bash
cd backend
AWS_REGION=ap-south-1
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
REPO=aegis-backend            # the ECR repo the API function already uses
aws ecr get-login-password --region $AWS_REGION | docker login --username AWS --password-stdin $ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com
docker build -f Dockerfile.lambda -t $REPO:latest .
docker tag $REPO:latest $ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com/$REPO:latest
docker push $ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com/$REPO:latest
```

(Rebuild and redeploy the API function from this image too: it now contains the journey/admin/short-link routes.)

## 2. Create the function with a CMD override

`ImageConfig.Command` overrides the image `CMD`, so no second image is needed.

```bash
IMAGE=$ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com/$REPO:latest
ROLE_ARN=<execution role ARN of the API function>   # AWSLambdaBasicExecutionRole only; no other IAM needed

aws lambda create-function \
  --function-name aegis-journey-watchdog \
  --package-type Image \
  --code ImageUri=$IMAGE \
  --role $ROLE_ARN \
  --image-config '{"Command":["app.workers.watchdog_lambda.handler"]}' \
  --timeout 55 --memory-size 512 \
  --region $AWS_REGION
```

To update later: `aws lambda update-function-code --function-name aegis-journey-watchdog --image-uri $IMAGE`.
Keep the timeout below 60 s so a run never overlaps the next one for long.

## 3. Environment variables

Copy the API function's values (the watchdog talks to Supabase and Firebase like the API does).

| Var | Required | Notes |
|---|---|---|
| `SUPABASE_URL`, `SUPABASE_KEY` | yes | service-role key |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | yes | single-line service-account JSON (needed for FCM pushes) |
| `FIREBASE_PROJECT_ID` | yes | must match the mobile app's project |
| `PUBLIC_BASE_URL` | yes | used to build the `/t/{code}` link inside pushes; same value as the API |
| `APP_SESSION_SECRET` | yes | `Settings` is shared; keep it identical to the API |
| `JOURNEY_*` | no | e.g. `JOURNEY_WATCHDOG_NO_CONTACT_MIN=5`, `JOURNEY_WATCHDOG_OVERDUE_MIN=10` (server defaults; per-journey thresholds stored on the journey win) |

```bash
aws lambda update-function-configuration --function-name aegis-journey-watchdog --region $AWS_REGION \
  --environment 'Variables={SUPABASE_URL=https://xxxx.supabase.co,SUPABASE_KEY=...,PUBLIC_BASE_URL=https://api.example.com,FIREBASE_PROJECT_ID=women-safety-3d446,APP_SESSION_SECRET=...,FIREBASE_SERVICE_ACCOUNT_JSON=...}'
```

(Prefer copying the API function's whole environment block rather than typing secrets on a command line.)

## 4. Schedule with EventBridge, rate(1 minute)

```bash
FN_ARN=$(aws lambda get-function --function-name aegis-journey-watchdog --query Configuration.FunctionArn --output text --region $AWS_REGION)

aws events put-rule --name aegis-journey-watchdog-every-minute \
  --schedule-expression "rate(1 minute)" --state ENABLED --region $AWS_REGION
RULE_ARN=$(aws events describe-rule --name aegis-journey-watchdog-every-minute --query Arn --output text --region $AWS_REGION)

aws lambda add-permission --function-name aegis-journey-watchdog \
  --statement-id eventbridge-every-minute --action lambda:InvokeFunction \
  --principal events.amazonaws.com --source-arn $RULE_ARN --region $AWS_REGION

aws events put-targets --rule aegis-journey-watchdog-every-minute \
  --targets "Id"="1","Arn"="$FN_ARN" --region $AWS_REGION
```

## 5. Test it

```bash
aws lambda invoke --function-name aegis-journey-watchdog --region $AWS_REGION \
  --cli-binary-format raw-in-base64-out --payload '{}' out.json && cat out.json
# {"ok": true, "checked": 3, "no_contact": 0, "overdue": 0, "expired": 0, "errors": 0}
aws logs tail /aws/lambda/aegis-journey-watchdog --follow --region $AWS_REGION
```

End-to-end check: start a journey from the app, stop pinging for > 5 minutes (or create one with
`JOURNEY_WATCHDOG_NO_CONTACT_MIN=1`), invoke the function, and confirm the circle receives
`JOURNEY_NO_CONTACT`; invoking again must report `no_contact: 0`. Each run also writes a `WATCHDOG_RUN`
row (module 21) to `system_logs`, visible in `GET /api/v1/admin/logs?module=21`.

## IAM

Nothing beyond `AWSLambdaBasicExecutionRole` (CloudWatch Logs). Supabase and FCM are reached over the internet with
the env-var credentials above; no VPC is required.
