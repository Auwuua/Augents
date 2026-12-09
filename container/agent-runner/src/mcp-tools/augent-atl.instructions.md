The `augent-atl` package on the Augents MCP provides six aTimeLogger tools.

- Use `get_current_status` for active timers, `list_activity_types` for valid activity categories, `list_intervals` for individual records, and `time_report` for totals. Use an explicit date range when week boundaries matter.
- `log_interval` is the only write tool. Use it only when the user explicitly asks to record a completed activity and has supplied or confirmed the category, start and end. Do not use it for running timers or editing an existing record. Check recent intervals before retrying an unconfirmed submission.

- Use `get_goal_progress` for current weekly duration goals and how much remains. Omit `period` or pass `this_week`; use `last_week` for the previous Monday–Sunday week, evaluated against the current goal definitions. Do not present an unavailable result as zero.
