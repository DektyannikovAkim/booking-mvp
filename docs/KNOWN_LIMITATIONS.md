# Known limitations and non-goals

This is a demo for an interview, **not an authorization to expose user PII on the public internet**.

1. **OTP is intentionally fake.** Code `0000` is universal; no SMS, rate-limiting, account recovery, resend counter, bot protection, antifraud or message provider. Network demo access requires a separate HTTP Basic password. Anyone with this access can use any test profile.
2. **SQLite/Node single-server assumptions.** The application uses one process, one persistent local DB file, synchronous access and an in-process retry loop. It is not designed for horizontal scaling, serverless functions, multi-worker dispatch, distributed locks or high traffic.
3. **Webhook delivery is at least once.** The event is persisted before send, and retries occur while the server is running. On a crash immediately after the receiver accepts the event, it can be redelivered. Receiver is idempotent by event ID. No dead-letter UI, advanced backpressure or arbitrary delivery policies.
4. **Schedule edits.** Existing bookings survive schedule changes even when outside new working hours. No direct admin cancellation/rescheduling. The admin cannot change timezone while any visit is upcoming or ongoing. Customers can cancel only before the start. Completion is time-based and does not confirm actual attendance.
5. **Date/time.** The UI and server share a 30-day horizon including today. Weekly hours have no date-specific overrides. Slots are local wall-clock 60-minute intervals. DST gaps/overlaps are blocked; there is no cross-midnight workday or services of arbitrary duration. For enterprise scheduling, add advanced recurrence modelling.
6. **No notifications/payments.** Client can see bookings only after phone login; no SMS, email, calendar sync, waiting list, reminders, buffers or payment step (not required).
7. **Security/product hardening before production.** Add a real OTP provider, brute-force prevention, consent/data-retention controls, structured audit log, centralized error tracking, operational alerting, accessibility testing, security review, TLS and backup/restore drills.
8. **Testing.** Automated unit and HTTP/SQLite integration tests are included and pass. Desktop and mobile-width browser journeys were verified separately from CI. npm audit covers the locked dependency tree. No physical device testing, WCAG audit, load test or backup restoration drill has been performed.
9. **Schema migrations.** The service upgrades v1 databases to v2 automatically on opening. Back up before upgrading. No automatic downgrade is provided.
10. **Demo hosting.** Local demo is available via `npm start`/Dockerfile. No public hostname, deployment or domain has been provisioned; a suitable machine with a persistent disk is needed for remote demonstration.
11. **Cross-calendar conflicts.** Capacity is enforced per administrator. A client may book overlapping visits with different administrators. The customer account shows both visits.
12. **Dashboard limits.** The administrator sees up to 100 bookings and 20 recent demo receipts. The receipt journal reflects only the built-in receiver. Only booking creation emits a webhook.
