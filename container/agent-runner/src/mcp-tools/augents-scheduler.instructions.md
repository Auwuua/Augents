The `augents-scheduler` tool package manages one-time wakes.

Call `schedule_wake` with `scheduledFor` and `content` to create one wake. Use ISO 8601 with the UTC offset or `Z`. Optionally pass `expiresAt` in the same format, later than `scheduledFor`; omit it for no expiry. A successful call returns a wake ID and the saved timestamp. Use `list_wakes` with no arguments to see pending wakes, and `cancel_wake` with the wake `id` to cancel one before dispatch. To reschedule, cancel the pending wake and create a new one.
