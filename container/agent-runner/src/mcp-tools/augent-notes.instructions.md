Use `working_note_read` with no arguments to read `working-note.md`. To edit it, call `working_note_patch` with one argument, `patch`, containing a Codex-style patch:

```diff
*** Begin Patch
*** Update File: working-note.md
@@
 ## This week
-Submit on Sunday.
+Submit on Saturday.
*** End Patch
```

Start each hunk with `@@`. Prefix unchanged lines with one space, removed lines with `-`, and added lines with `+`. Use exact context and put multiple hunks in file order. To append, put an addition-only hunk last; to require a match at the end of the note, put `*** End of File` after the hunk. To write the first content of an empty note, use `*** Add File: working-note.md` and prefix every new line with `+`.

On a conflict, nothing is saved; use the returned current text to revise the patch. The host sets `updatedAt` automatically. Do not pass it to either tool.
