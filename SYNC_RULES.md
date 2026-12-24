# Sync rules

These rules are shared by VaultBridge (iPhone) and Git Sync Desktop (Obsidian
plugin). Both apps automatically combine compatible edits. When a choice is needed,
they protect both originals and pause before uploading. Git history and
recovery references retain the original versions.

## A. Saving this device's own edits

Edits save without asking. Rewording, ticking, unticking, deleting a few lines,
moving or re-indenting tasks, renaming headings and whitespace changes are all
ordinary editing, including in a note that just arrived from another device.

A save pauses for a check only when:

1. **A note went back to an older version.** After a note arrived from the
   other device, this device's copy again holds everything the older version
   had and none of what the other device added. That is the shape of a stale
   editor buffer saved over newer text. Ticks and new typing on top of the old
   text do not hide it; a reworded arriving line is an edit, not a loss.
2. **Most of a note was removed.** At least 10 non-empty lines gone and at
   most half the note left.
3. **A received file was deleted**, or a received non-Markdown file (outside
   `.obsidian/`) returned to exactly its previous bytes.
4. **Many files were deleted at once** (20 or more, or 5 or more that make up
   a fifth of the vault).

Protection of a received file ends when this device saves its own version of
it. An approved change is never asked about again.

## B. Combining with the other device

Combined without asking:

| Situation | Result |
|---|---|
| Only one device changed a passage | That change |
| Both made the same change | That change |
| Changes on different or adjacent lines | Both |
| One ticks a task, the other rewords it | Reworded and ticked |
| Both change a task's state differently | The completed state |
| Both add different lines at the same place | Both; other device's lines first |
| Both created the same note; identical, or one holds all of the other | The fuller note |
| Only line endings or trailing spaces differ | This device's text |
| `.obsidian/**/*.json`, different keys | Merged key by key |
| `.obsidian/**/*.json`, same key, different values | The newer save's value |

## C. Review conflicting files before upload

When the same passage is rewritten differently, a deletion overlaps an edit,
a new note has two incompatible versions, a file is renamed two ways or an
attachment has two versions, pause the merge. Leave notes free of conflict
markers. A background sync reports the pending review without deciding for
the user. Earlier automatic combinations remain available for review.

Show each path and the disputed text with line numbers and changed words.
Offer full originals and surrounding context. Select one result per file.

| Choice | Result |
|---|---|
| Keep iPhone or this computer | Use the entire local original, excluding server-only edits |
| Keep server | Use the entire server original, excluding local-only edits |
| Merge into one | Include compatible edits and select local, server or both for each disputed passage. Both puts the server wording first. Save the editable preview |
| Keep two files | Preserve the local original in place and the server original beside it as `name (Server).ext`, then `name (Server 2).ext` and so on if taken |

Only merge readable notes. Do not offer separate copies for Obsidian settings.
Show explicit deletion and filename choices for missing or renamed paths.
Show the exact destination of a second file before confirmation.

Selections remain editable through the summary. Later leaves the repository
unchanged and keeps the draft in memory while the app is running. Before
applying, recheck all original versions, working files and copy destinations.
Back up files before replacing or removing them. An incomplete review cannot
upload. After confirmation, finish a normal sync and verify the server. A
manual local merge remains local. An interrupted review resumes from the
remaining conflicts.
