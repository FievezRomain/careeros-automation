# V1-053 Telegram notifications

Import both workflows into the private CareerOS n8n instance. Leave them
inactive until the Communication migration, credentials and trusted origins
are configured. Restrict access to executions and enable environment access
for these nodes. Disable execution data persistence and proxy logging of
bot URLs and authorization headers.

| Configuration | Purpose |
| --- | --- |
| `COMMUNICATION_SERVICE_URL` | Trusted internal Communication origin |
| `CAREEROS_WEB_URL` | Trusted HTTPS CareerOS frontend origin |
| `CAREEROS_TELEGRAM_BOT_TOKEN` | Bot token from the runtime secret store |
| `CAREEROS_TELEGRAM_BOT_ACTOR_TOKEN` | Rotated service token with `notifications:telegram:bot` |
| `CAREEROS_TELEGRAM_DELIVERY_INGRESS` | n8n Header Auth credential for `X-CareerOS-Workflow-Key` |
| `CAREEROS_TELEGRAM_BOT_INGRESS` | n8n Header Auth credential for `X-Telegram-Bot-Api-Secret-Token` |

After publication, configure the bot via
[Telegram setWebhook](https://core.telegram.org/bots/api#setwebhook) with
`allowed_updates` restricted to `message` and the secret from the matching
header credential. A private `/start` sends one challenge code to that chat.
CareerOS confirms the code with the signed-in person's action. Use a fresh
`/start` when code delivery is unconfirmed.

The trusted relay invokes `POST /webhook/v1/telegram-notifications` with
`{ "requestId": "<uuid>" }`, a UUID in `X-Correlation-ID` and an owner-bound
bearer with `notifications:delivery:write`. Obtain due request IDs from
Communication synchronization or owned history. Communication checks the
person's consent, current association, category and time before each claim.
The message gives the reason and a CareerOS link. Telegram link previews
are disabled and the call does not enable paid broadcast.

The relay can poll `sending` with the same request ID. On
`retry_scheduled`, invoke the same request ID at `retryAt` with a current
owner-bound bearer. The workflow handles brief waits inline while the request
is open. A rate-limit response must contain a valid
[`retry_after` field](https://core.telegram.org/bots/api#responseparameters).
Communication caps the total attempts at three. The result command can replay
the same claim and body up to three times within the workflow. A missing or
ambiguous acknowledgment is recorded as `uncertain`. If reporting is
unavailable, the unresolved claim becomes `uncertain` when its window
expires. The person's history retains these outcomes.

In a rollout, publish Communication and apply its migration before activating
either export. In a rollback, deactivate both webhooks first. Preserve the
delivery attempt ledger so a later activation can recognize prior sends.
