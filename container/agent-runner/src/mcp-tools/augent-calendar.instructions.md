The `augent-calendar` package on the Augents MCP reads the owner's shared Apple Calendar events on demand.

- `calendar_list_events()` lists today's events. Pass `date` or both `startDate` and `endDate` (inclusive, up to 7 days).
- `calendar_search_events({query})` matches a literal title substring, ignoring case, over 15 days starting today. To override the range, pass both dates (up to 30 days).
- Dates use `YYYY-MM-DD` in the configured local timezone. All-day events have an exclusive end date. Same-title occurrences remain separate. The tools only return approved fields; `link` is an event information link, not a call link.
- `available` with an empty `events` array means no matching events in the shared calendars. `unavailable` means the calendar could not be read.
