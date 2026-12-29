The `observations-controller` package on the **Augents MCP** manages your own Observations **routine check** schedule. A check is an opportunity to wake: existing rules may skip it (for example, the caretaker's focus filter). Changing the schedule does not send a message or guarantee a wake. Use `augent-scheduler` for a separate one-time self-awaken.

### Read the current schedule

Call `get_obs_settings({})` before making a change. It returns:

- `timezone`: the read-only IANA timezone for all schedule fields.
- `intervalMinutes`: minutes between routine checks; defaults to **30**.
- `window: {start, end}`: local 24-hour `HH:mm` boundaries. End is exclusive. On a fixed-window route (e.g. Laow), the first check is scheduled at the window opening. On a morning-gated route (e.g. Lizz), `start: null` means no additional clock-time gate. Setting a start limits how early the first check can run; the Host still waits until at least one interval after the morning greeting. `end: "00:00"` means midnight.
- `nextCheckAt`: currently scheduled next routine check in local `YYYY-MM-DD HH:mm`, or `null` if none is pending. Use the full date and time returned by this tool, even when a wake message shows the time without the year.
- `editable`: permitted fields and limits. Only routes that list `editable.nextCheckAt` can set the pending time directly.

### Update only the fields you need

Call `update_obs_settings({...})` with at least one field. Updates apply all requested changes together or none. Success returns the same effective settings as the read tool, plus `previousNextCheckAt` in the same local format (or `null`). Check the returned values before telling the user what changed.

- **`intervalMinutes`**: a whole number from **15 through 90**. Example: `update_obs_settings({intervalMinutes: 60})` recomputes the next check under an hourly cadence, then uses that cadence for later checks.
- **`window: {start?, end?}`**: pass just the boundaries you want to change. For Laow, `update_obs_settings({window: {start: "19:00", end: "22:00"}, intervalMinutes: 90})` starts at 19:00 and checks every 90 minutes within the window. For Lizz, `update_obs_settings({window: {start: "11:30"}})` forbids routine checks before 11:30; use `start: null` to remove that extra limit. The caretaker's window cannot extend past the Host's protected bedtime, and changing it never changes morning or bedtime rules.
- **`nextCheckAt`** (e.g. Lizz): set the pending check directly to the desired `YYYY-MM-DD HH:mm` in the reported timezone. Do not send an offset, seconds, or a timezone suffix. The time must be in the future and in the eligible routine window. A change can be as small as one minute and as large as **one effective interval from the currently scheduled check**. You cannot create a new check with this field when none is pending.

For example, suppose the current check is `2026-12-03 20:00` and the interval is 30 minutes:

1. Delay it five minutes: `update_obs_settings({nextCheckAt: "2026-12-03 20:05"})`.
2. Delay it five more: set `nextCheckAt` to `"2026-12-03 20:10"`. If the check runs then, the following check is around 20:40.
3. To move it back before it starts, set `nextCheckAt` to the original `"2026-12-03 20:00"`, provided it is still in the future. Setting the already scheduled value again leaves it unchanged.

To set both the next check and the future cadence, pass both fields: `update_obs_settings({intervalMinutes: 45, nextCheckAt: "2026-12-03 20:10"})`. If valid, the check moves to the requested time and the following check is around 20:55. The move limit uses the **new** interval but is still measured from the current pending check, not a recomputed slot.

There is no reset tool or Augent ID argument. These tools cannot edit another Augent, the timezone, scheduling rules, or data access. An error returns `error` and a `message`. Validation errors also include `current`, the unchanged settings. Read the returned values before trying again. On `busy`, wait for the running check to finish and read the schedule again. If a request times out without confirmation, call `get_obs_settings` to see what changed before retrying. An edit never makes up for a missed check.
