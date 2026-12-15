---
name: tessera-cli
description: Operate Tessera-managed Projects, Worktrees, and Sessions through the injected version-matched control CLI. Use when an agent running inside Tessera needs to inspect its caller context, create an isolated Worktree, launch or observe a Session, send a follow-up at a known input boundary, stop a live runtime, or show a workspace video to the user who asked to watch it.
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

## Archive a Session

Archive an exact Session ID when the user requests it or the authorized work includes retiring that Session:

```sh
"$TESSERA_CLI_COMMAND" session archive "$session_id" --json
```

Archive stops the Session's backing runtimes and preserves its conversation and Worktree, including when it is the Worktree's last Session. Siblings remain active. `session stop` only stops a runtime; it does not archive the Session.

An archived Session leaves the normal CLI list and cannot be shown, started, read, or prompted through that active Session interface. Repeating archive on the known ID is supported while its parent Worktree remains active; the existing app UI handles restore. A child of an archived Worktree cannot be archived independently.

Have the parent archive a worker after inspecting its result. Self-archive can terminate the invoking runtime before it receives the response. Never archive a pre-existing Session outside the user's authorized scope.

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
