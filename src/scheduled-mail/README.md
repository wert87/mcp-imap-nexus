# Scheduled Mail (experimental, opt-in)

The Scheduled Mail module is disabled by default. To enable on the HTTP server:

```env
MCP_IMAP_SCHEDULED_MAIL_ENABLED=true
```

Requires a read-write HTTP configuration with SMTP sending enabled. It uses the same persistent SQLite database and `MCP_IMAP_SECRET_KEY` as the account store. Keep the database on a durable volume and back it up. No external queue or separate container is required.

## MCP tools

- `schedule_email`: queues a message for an ISO-8601 timestamp with timezone; returns a job ID.
- `list_scheduled`: shows the authenticated user's queue, with optional status filter.
- `cancel_scheduled`: atomically cancels an unclaimed job.
- `get_scheduled`: retrieves a job status and metadata.
- `idempotency_key` on `schedule_email` prevents repeat scheduling for the same user and key.

Only clients with both `mail:send` and `mail:schedule` permission can use these tools. The worker revalidates the account and mailbox send permission before SMTP transmission. A client disconnect does not stop the worker.

## Operational behavior

The server polls every 10 seconds, claiming due jobs atomically. The message payload is AES-256-GCM encrypted in SQLite. Jobs in `sending` whose leases expire after a crash become `delivery_unknown`, rather than being resent automatically. This prevents automatic duplicate mail in ambiguous SMTP outcomes.

## Current limitations — do not enable for production campaigns yet

This is an initial implementation, not feature-complete:
- Scheduling a reply to an existing message and copying attachments from existing messages is not yet implemented.
- SMTP acceptance is tracked, but saving a copy to the IMAP Sent folder is not yet implemented.
- Automatic retries for confirmed transient SMTP failures are not yet implemented; SMTP errors are conservatively marked `delivery_unknown`.
- Revocation or expiry of an originating personal Bearer token blocks its queued jobs at delivery. OAuth grant revocation is not yet tracked per queued job.
- Per-user queue dashboard is available; cross-user administrative operations are intentionally not exposed.
- Idempotency keys are supported, but per-user quotas and rate limits are not yet implemented.

Do not set `MCP_IMAP_SCHEDULED_MAIL_ENABLED=true` until these gaps are addressed and the CI test suite passes.
