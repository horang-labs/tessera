---
name: tessera-cli
description: Operate Tessera-managed Projects, Worktrees, and Sessions through the injected version-matched control CLI. Use when an agent running inside Tessera needs to inspect its caller context, find a past Session the user half-remembers and show it in their Tessera window, create an isolated Worktree, launch or observe a Session, send a follow-up at a known input boundary, stop a live runtime, show, open or close a file or document in the user's Tessera window (in a tab or beside the Session) when they ask to see it, show a workspace video to the user who asked to watch it, or push a phone notification when the user asked to be told once work is finished.
---

# Tessera CLI

Use Tessera's injected CLI only as a low-level resource-control interface. Keep the user's purpose and success criteria outside Tessera's resource model.

## Establish the managed context

1. Check that both `TESSERA_ENV=1` and a non-empty `TESSERA_CLI_COMMAND` are present. If either check fails, stop and explain that this is not a Tessera-managed Session.
2. Treat `TESSERA_CLI_COMMAND` as one executable path. Quote it for every invocation and never pass it through `eval` or split it into shell words.
3. Confirm the exact runtime and caller context before changing resources:

```sh
"$TESSERA_CLI_COMMAND" status --json
```

Use structured `data` and `error` objects instead of scraping human-readable output. Use the bridge's version-matched `--help` at the relevant command level when syntax is unclear; do not infer unsupported flags or rely on this skill as an exhaustive command reference. Never search for runtime descriptors, endpoints, ports, or credentials.

## Open a video for the user

When a user request contains a Tessera video surface ID, find the requested MP4 first. Ask which file they meant if ambiguous. Use `"$TESSERA_CLI_COMMAND" session open-video "<surface-id-from-request>" "relative/path.mp4" --json` with a path relative to the session workspace. The phone that submitted the PTY prompt receives the player. On INPUT_NOT_ACCEPTED ask the user to reopen the panel and repeat the request. For a desktop request without a video surface ID use the usual desktop player.

## Show a file to the user

When the user asks you to open, show, or close a file ("open A.txt", "put A.md beside this", "close it"), show it in their Tessera window instead of an external editor:

```sh
"$TESSERA_CLI_COMMAND" file open "docs/A.md" --json
"$TESSERA_CLI_COMMAND" file open "/mnt/e/shared/A.txt" --side --json
"$TESSERA_CLI_COMMAND" file close "docs/A.md" --json
```

Use `--side` when the user wants it at the side, in the next panel, or visible while you work; without it the file opens in its own tab. Relative paths start from your current directory, and files outside the workspace work too. An open file updates by itself when you edit it, so do not reopen it after each change, and do not paste its contents into the chat.

`placement` reports `side` or `tab`; `--side` falls back to `tab` on a phone or when the panel is too narrow, so mention that if it happens. On `FILE_HAS_UNSAVED_CHANGES` the user is editing that file in Tessera: ask them to save or discard first, and do not overwrite the file. Open files only when the user asks.

## Notify the user's phone

The message arrives in the user's Telegram chat with the Tessera Master. Send one only when the user asked to be notified, for example "tell me when it's done". Send it once, as the last step after the work and its verification are finished, or when that work cannot continue without the user:

```sh
"$TESSERA_CLI_COMMAND" notify "Build finished: 2 of 40 tests fail" --json
```

Write one line in the user's language and lead with the outcome. Tessera adds the Session title and a link. The text passes through Telegram, so leave out code, logs, file contents, and credentials. On `NOTIFICATION_NOT_CONFIGURED`, tell the user to connect Telegram in the Master's settings in Tessera. On `NOTIFICATION_FAILED`, report it in your answer instead of repeating the command.

## Select resources safely

- Use `--current` only when `TESSERA_PROJECT_ID` was injected and `status --json` confirms that Project in the caller context.
- Otherwise select an existing Project by its exact ID. Display names and filesystem paths are not selectors.
- Create a Worktree only with an explicit new branch name and explicit start point. Never infer either value from the current shell, Project defaults, or UI state.
- Save the returned `worktreeId` and use that exact opaque ID for every later Worktree or Session operation.
- Save the returned `sessionId` and use that exact opaque ID for every later Session operation.
- Do not prompt, send keys to, stop, or otherwise change a pre-existing Worktree or Session unless the user explicitly directs that change.

Create an isolated Worktree with explicit Git inputs:

```sh
"$TESSERA_CLI_COMMAND" worktree create --current \
  -b "$new_branch" "$start_point" --json
```

If `--current` is unavailable, use `--project "$project_id"` with an exact observed Project ID. If preparation fails, preserve the returned resource information, stop the autonomous recipe, and report the structured error. Continue past preparation failure only when the user explicitly requests recovery.

## Put Worktrees into a Collection

Collections group a Project's Worktrees in the app. Use only Collections the user already made; never create or guess one, and select by exact ID, not by label. List them, then pass the chosen ID when creating a Worktree, or move an existing Worktree the user pointed you to:

```sh
"$TESSERA_CLI_COMMAND" collection list --current --json
"$TESSERA_CLI_COMMAND" worktree create --current \
  -b "$new_branch" "$start_point" --collection "$collection_id" --json
"$TESSERA_CLI_COMMAND" worktree move "$worktree_id" --collection "$collection_id" --json
"$TESSERA_CLI_COMMAND" worktree move "$worktree_id" --no-collection --json
```

`COLLECTION_NOT_FOUND` means the ID is not a Collection of that Worktree's Project; the Worktree is not created in that case. Every Worktree in the JSON output reports `collectionId` (`null` when it is in none). Move a pre-existing Worktree only when the user asks.

## Launch and observe a Session

Choose an explicit provider ID; do not silently inherit the caller's provider. When the user explicitly chooses a Claude Code or Codex model or effort, pass it with `--model` and `--effort`; otherwise omit both options so the provider's own defaults remain in effect. For Codex, pass `--fast` or `--no-fast` only when the user explicitly chooses that service tier. Do not invent a model, effort, or service tier on the user's behalf. For a multiline initial prompt, prefer stdin so shell quoting cannot alter the content:

```sh
"$TESSERA_CLI_COMMAND" session launch \
  --worktree "$worktree_id" \
  --provider "$provider_id" \
  --model "$model_id" \
  --effort "$effort" \
  --prompt-file - \
  --json <<'TESSERA_PROMPT'
<initial instructions>
TESSERA_PROMPT
```

When the user explicitly selects a Codex service tier, add exactly one of `--fast` or `--no-fast` to that command.

The same `--model`, `--effort`, `--fast`, and `--no-fast` options are accepted by `session create`; the stored selection is applied later by `session start` and reapplied when the provider conversation resumes. Model and effort selection currently apply only to `claude-code` and `codex`. Fast selection applies only to `codex`; `--no-fast` is an explicit opt-out and is not equivalent to omitting both flags.

Use `--no-prompt` only when an intentionally empty interactive Session is required. Use `--allow-preparation-failure` only for the explicit recovery case described above.

Wait for an observable lifecycle boundary and then read the current screen:

```sh
"$TESSERA_CLI_COMMAND" session wait "$session_id" \
  --for turn-complete --json
"$TESSERA_CLI_COMMAND" session read "$session_id" --json
```

`turn-complete` means only that the provider ended its current response. It is not proof that the requested work succeeded. Inspect the returned output and the Worktree repository state, including relevant diffs and verification results, before deciding what to report or whether another prompt is needed.

Send follow-up text through the Session prompt operation, preferably from stdin when multiline:

```sh
"$TESSERA_CLI_COMMAND" session prompt "$session_id" --file - --json <<'TESSERA_PROMPT'
<follow-up instructions>
TESSERA_PROMPT
```

Use `session send-keys` only after `session read` or `session wait` shows a specific input or permission boundary. A visible permission prompt is not authorization: obtain user approval before sending a key that grants authority beyond the user's existing request. Send only documented named keys such as `enter`, `escape`, or `ctrl-c`; never use it as a general terminal-input channel.

Stop a live runtime only when the user requests it or the user-approved operation requires cancellation:

```sh
"$TESSERA_CLI_COMMAND" session stop "$session_id" --json
```

After any non-zero response, read the structured error code and details, consult version-matched help if needed, and avoid speculative recovery that would change existing resources.

## Find and show a past Session

When the user is looking for an earlier conversation, search every Session they have, including chat Sessions, Sessions outside managed Worktrees, and archived ones:

```sh
"$TESSERA_CLI_COMMAND" session search conpty renderer --json
```

Every word must appear, case-insensitively, in the title, Project name, Worktree title, branch, Session ID, or provider session ID. Results are newest first; narrow them with `--current`, `--project "$project_id"`, `--active-only`, or `--limit` (1-100, default 20). `truncated: true` means more matched than were returned. An empty query lists the most recent Sessions.

Titles are short summaries, so a remembered detail often appears only in the conversation itself. Then search the provider transcripts on your own filesystem, for example with `rg -l` under `~/.claude/projects` for Claude Code or `~/.codex/sessions` and `~/.tessera/codex-overlay` for Codex. A transcript's file name carries its provider session ID; pass that ID to `session search` to find the Tessera Session. Each result's `transcriptPath` is where the CLI last reported its transcript, already in your path style; the file may have moved since, so fall back to the provider session ID when it is missing.

Present the likely matches to the user with title, Project, branch, and `updatedAt`, and let them choose. Do not open, prompt, or otherwise change a found Session on your own initiative.

When the user asks to see one, show it in their Tessera window:

```sh
"$TESSERA_CLI_COMMAND" session open "$session_id" --json
```

This behaves like the user selecting the Session in the sidebar: it switches to the Session's Project and tab in the desktop app, even when that window is behind other apps or minimized, and in any browser window that is currently visible. Success means at least one window showed it; if the user may be looking elsewhere, mention that it is open in Tessera. `UI_UNAVAILABLE` means no window took the request, for example because only a locked phone or a background browser tab is connected; tell the user instead of retrying.

## Rename a Session

For an explicit rename request, use `session rename` even when `session progress get` reports `titlePinned: true`. For the current Session, get its ID from `data.sessionId` and verify the new `data.title` with `session progress get --json` afterward. Progress updates can succeed while preserving a pinned title. Pass the exact ID and the new title as one quoted argument:

```sh
"$TESSERA_CLI_COMMAND" session rename "$session_id" "ConPTY renderer root cause" --json
```

This is the same rename as the app's own: every Session that `session search` finds can be renamed, including chat and archived ones, and open windows update immediately. The title is trimmed and must be a single line of at most 100 characters. For a title that starts with `-`, end the command with `-- "$title"`. Rename only when the user asks; do not retitle Sessions on your own initiative.

## Archive a Session

Archive an exact Session ID when the user requests it or the authorized work includes retiring that Session:

```sh
"$TESSERA_CLI_COMMAND" session archive "$session_id" --json
```

Archive stops the Session's backing runtimes and preserves its conversation and Worktree, including when it is the Worktree's last Session. Siblings remain active. `session stop` only stops a runtime; it does not archive the Session.

An archived Session leaves the normal CLI list and cannot be shown, started, read, or prompted through that active Session interface. Repeating archive on the known ID is supported while its parent Worktree remains active. `session unarchive "$session_id" --json` restores it. A child of an archived Worktree cannot be archived independently.

Have the parent archive a worker after inspecting its result. Self-archive can terminate the invoking runtime before it receives the response. Never archive a pre-existing Session outside the user's authorized scope.

## Archive a Worktree

Archive an exact Worktree ID when the user requests it or the authorized work includes retiring that Worktree:

```sh
"$TESSERA_CLI_COMMAND" worktree archive "$worktree_id" --json
"$TESSERA_CLI_COMMAND" worktree unarchive "$worktree_id" --json
```

This is the app's own archive: it stops every Session in the Worktree and hides the Worktree with all of its Sessions. The folder, branch, and conversations stay, but the user's retention setting may later delete an archived Worktree's folder, so check for uncommitted or unpushed work first and tell the user about any. `worktree list` omits archived Worktrees, so keep the ID if you may need to restore it.

`WORKTREE_UNAVAILABLE` on unarchive means the folder is already gone. Archiving the Worktree you are running in stops your own Session before the response arrives; do it only when the user asks for exactly that, and as the last step.

## Delete a Session

When the user requests deleting a Session, use its exact observed ID:

```sh
"$TESSERA_CLI_COMMAND" session delete "$session_id" --json
```

Delete stops the runtime and removes the Session and its conversation history using the
app's deletion lifecycle. The Worktree, its files, and sibling Sessions remain. An active
or individually archived Session can be deleted while its parent Worktree is active.
A deleted or unknown ID returns `SESSION_NOT_FOUND`; deletion cannot be undone.
Only delete existing Sessions within the user's explicitly authorized scope. Prefer having
the parent delete a worker: deleting the invoking Session can stop it before a response arrives.
