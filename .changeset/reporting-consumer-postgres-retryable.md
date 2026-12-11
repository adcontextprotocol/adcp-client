---
'@adcp/sdk': patch
---

Reliable Reporting consumer PostgreSQL failures continue to retain the database error as `cause` and expose `REPORTING_CONSUMER_POSTGRES_RETRYABLE` on transient connection, timeout, serialization, and deadlock failures. Callers can distinguish retryable persistence failures from permanent database errors without parsing messages.
