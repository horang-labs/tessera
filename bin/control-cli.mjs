import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';

const CONTROL_API_VERSION = 1;
const CONTROL_DESCRIPTOR_ENV = 'TESSERA_CONTROL_DESCRIPTOR';
const CONTROL_DESCRIPTOR_OPTION = '--control-descriptor';
const MAX_DESCRIPTOR_BYTES = 16 * 1024;
const MAX_INITIAL_PROMPT_BYTES = 16_384;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 5_000;
// The server owns the ten-minute preparation deadline. Leave additional room
// for the preceding Git worktree creation, which intentionally has no short
// timeout because large repositories can take materially longer to checkout.
const MUTATION_REQUEST_TIMEOUT_MS = 30 * 60 * 1000;
const execFileAsync = promisify(execFile);

export function isControlInvocation(argv) {
  if (argv.some((arg) => (
    arg === CONTROL_DESCRIPTOR_OPTION || arg.startsWith(`${CONTROL_DESCRIPTOR_OPTION}=`)
  ))) {
    return true;
  }
  const args = withoutDescriptorSelector(argv);
  return args[0] === 'status'
    || args[0] === 'notify'
    || args[0] === 'project'
    || args[0] === 'collection'
    || args[0] === 'worktree'
    || args[0] === 'session';
}

export async function runControlCli(options) {
  const { argv, packageRoot, env = process.env } = options;
  const json = hasGlobalOption(argv, '--json');
  if (hasGlobalOption(argv, '--help') || hasGlobalOption(argv, '-h')) {
    try {
      validateHelpInvocation(argv);
    } catch (error) {
      return writeFailure(
        json,
        2,
        'INVALID_USAGE',
        error.message || 'Invalid Control CLI usage.',
      );
    }
    if (json) {
      return writeEnvelope(true, {
        ok: true,
        apiVersion: CONTROL_API_VERSION,
        data: { usage: controlUsage() },
      }, 0);
    }
    process.stdout.write(controlUsage());
    return 0;
  }
  let invocation;
  try {
    invocation = parseControlInvocation(argv, env);
    await materializePromptChoice(invocation, env);
    if (invocation.kind === 'file-open' || invocation.kind === 'file-close') {
      invocation.requestBody.cwd = env.TESSERA_CLI_CWD?.trim() || process.cwd();
    }
  } catch (error) {
    return writeFailure(
      json,
      error instanceof ControlCliInputError ? 1 : 2,
      error instanceof ControlCliInputError ? error.code : 'INVALID_USAGE',
      error.message || 'Invalid Control CLI usage.',
    );
  }

  let descriptor;
  try {
    descriptor = await readLiveDescriptor(invocation.descriptorPath);
  } catch {
    return writeFailure(json, 1, 'INSTANCE_UNAVAILABLE', 'The selected Tessera runtime is unavailable.');
  }

  let cliAppVersion;
  try {
    const packageJson = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8'));
    if (typeof packageJson.version !== 'string' || !packageJson.version.trim()) {
      throw new Error('invalid package version');
    }
    cliAppVersion = packageJson.version.trim();
  } catch {
    return writeFailure(json, 1, 'INSTANCE_UNAVAILABLE', 'The Tessera CLI installation is unavailable.');
  }
  if (
    descriptor.controlApiVersion !== CONTROL_API_VERSION
    || descriptor.appVersion !== cliAppVersion
  ) {
    return writeFailure(
      json,
      1,
      'CONTROL_VERSION_MISMATCH',
      'The Tessera CLI and selected runtime are not compatible.',
    );
  }

  let response;
  try {
    response = await requestControl(descriptor, invocation, env, cliAppVersion);
  } catch {
    return writeFailure(json, 1, 'INSTANCE_UNAVAILABLE', 'The selected Tessera runtime is unavailable.');
  }

  if (!isControlEnvelope(response)) {
    return writeFailure(json, 1, 'INSTANCE_UNAVAILABLE', 'The selected Tessera runtime returned an invalid response.');
  }

  if (!response.ok) {
    return writeEnvelope(
      json,
      response,
      ['PREPARATION_TIMEOUT', 'WAIT_TIMEOUT'].includes(response.error.code) ? 124 : 1,
      invocation.kind,
    );
  }

  if (
    invocation.kind === 'status'
    && (
      response.data?.instanceId !== descriptor.runtimeId
      || response.data?.appVersion !== descriptor.appVersion
      || response.data?.controlVersion !== descriptor.controlApiVersion
    )
  ) {
    return writeFailure(json, 1, 'INSTANCE_UNAVAILABLE', 'The selected Tessera runtime did not match its descriptor.');
  }

  const validatedData = validateSuccessData(invocation.kind, response.data);
  if (validatedData === INVALID_SUCCESS_DATA) {
    return writeFailure(
      json,
      1,
      'INSTANCE_UNAVAILABLE',
      'The selected Tessera runtime returned an invalid response.',
    );
  }

  return writeEnvelope(json, { ...response, data: validatedData }, 0, invocation.kind);
}

export function controlUsage() {
  return `Control commands:
  tessera status [--json]
  tessera notify (<message> | --file <path|->) [--source <name>] [--json]
    Sends a message to the user's Telegram chat with the Master. Outside a Session, --source says who is writing.
  tessera file open <path> [--side] [--json]
    Shows a file in the user's Tessera window, with --side next to the current Session. It updates live as the file changes.
  tessera file close <path> [--json]
  tessera project list [--json]
  tessera project show <project-id> [--json]
  tessera worktree list (--current | --project <project-id>) [--json]
  tessera worktree show <worktree-id> [--json]
  tessera worktree create (--current | --project <project-id>) [--mode <branch-off|checkout-branch>] -b <branch> [<start-point>] [--title <title>] [--collection <collection-id>] [--json]
  tessera worktree move <worktree-id> (--collection <collection-id> | --no-collection) [--json]
  tessera worktree archive <worktree-id> [--json]
    Stops every Session in the Worktree and moves it to the archive. The folder and branch stay until retention cleanup.
  tessera worktree unarchive <worktree-id> [--json]
  tessera collection list (--current | --project <project-id>) [--json]
    Collections are made by the user in the app; use one only by its exact ID from collection list.
  tessera session list --worktree <worktree-id> [--json]
  tessera session show <session-id> [--json]
  tessera session search [<query>...] [--current | --project <project-id>] [--active-only] [--limit <1-100>] [--json]
  tessera session open <session-id> [--json]
  tessera session progress get [--json]
  tessera session progress update --set field=value [--set field=value ...] [--json]
    Current Session fields: title, purpose, progress, stage, remaining. Empty values clear non-title fields.
  tessera session rename <session-id> <title> [--json]
  tessera session create --worktree <worktree-id> --provider <provider-id> [--title <title>] [--model <model>] [--effort <level>] [--fast | --no-fast] [--json]
  tessera session start <session-id> (--prompt <text> | --prompt-file <path|-> | --no-prompt) [--allow-preparation-failure] [--json]
  tessera session launch --worktree <worktree-id> --provider <provider-id> (--prompt <text> | --prompt-file <path|-> | --no-prompt) [--title <title>] [--model <model>] [--effort <level>] [--fast | --no-fast] [--allow-preparation-failure] [--json]
  tessera session open-video <surface-id> <workspace-relative.mp4> [--json]
  tessera session read <session-id> [--json]
  tessera session wait <session-id> --for <running|turn-complete|input-required|runtime-exit> [--timeout <seconds>] [--json]
  tessera session prompt <session-id> (--text <text> | --file <path|->) [--json]
  tessera session send-keys <session-id> <enter|escape|ctrl-c|up|down|left|right>... [--json]
  tessera session stop <session-id> [--json]
  tessera session archive <session-id> [--json]
  tessera session unarchive <session-id> [--json]
  tessera session delete <session-id> [--json]

Runtime selection:
  --control-descriptor PATH  Select one exact local Tessera runtime.
`;
}

function parseControlInvocation(argv, env) {
  let descriptorPath = env[CONTROL_DESCRIPTOR_ENV]?.trim() || '';
  let descriptorSeen = false;
  let jsonSeen = false;
  const commandArgs = [];
  const partitioned = partitionAtOptionTerminator(argv);

  for (let index = 0; index < partitioned.before.length; index += 1) {
    const arg = partitioned.before[index];
    if (isLiteralValueOption(arg)) {
      commandArgs.push(arg);
      if (index + 1 < partitioned.before.length) {
        commandArgs.push(partitioned.before[index + 1]);
        index += 1;
      }
      continue;
    }
    if (arg === '--json') {
      if (jsonSeen) throw new Error('--json may be supplied only once.');
      jsonSeen = true;
      continue;
    }
    if (arg === CONTROL_DESCRIPTOR_OPTION) {
      if (descriptorSeen) throw new Error(`${CONTROL_DESCRIPTOR_OPTION} may be supplied only once.`);
      const value = partitioned.before[index + 1];
      if (!value || value.startsWith('-')) {
        throw new Error(`${CONTROL_DESCRIPTOR_OPTION} requires a path.`);
      }
      descriptorPath = value;
      descriptorSeen = true;
      index += 1;
      continue;
    }
    if (arg.startsWith(`${CONTROL_DESCRIPTOR_OPTION}=`)) {
      if (descriptorSeen) throw new Error(`${CONTROL_DESCRIPTOR_OPTION} may be supplied only once.`);
      descriptorPath = arg.slice(CONTROL_DESCRIPTOR_OPTION.length + 1);
      if (!descriptorPath) throw new Error(`${CONTROL_DESCRIPTOR_OPTION} requires a path.`);
      descriptorSeen = true;
      continue;
    }
    commandArgs.push(arg);
  }
  if (partitioned.terminated) commandArgs.push('--', ...partitioned.after);

  if (!descriptorPath) {
    throw new Error('No Tessera Control runtime was selected.');
  }

  if (commandArgs.length === 4 && commandArgs[0] === 'session' && commandArgs[1] === 'open-video') {
    return { descriptorPath, kind: 'session-open-video',
      requestPath: '/__tessera/control/v1/open-video', requestBody: { surfaceId: commandArgs[2], path: commandArgs[3] } };
  }

  if (commandArgs.length === 1 && commandArgs[0] === 'status') {
    return {
      descriptorPath,
      kind: 'status',
      requestPath: '/__tessera/control/v1/status',
    };
  }

  if (commandArgs[0] === 'notify') {
    const words = [];
    const options = {};
    for (let index = 1; index < commandArgs.length; index += 1) {
      const arg = commandArgs[index];
      if (arg === '--') {
        words.push(...commandArgs.slice(index + 1));
        break;
      }
      if (arg === '--file' || arg === '--source') {
        const value = commandArgs[index += 1];
        if (!value?.trim() || options[arg]) throw new Error(`Notify requires one value for ${arg}.`);
        options[arg] = value;
      } else if (arg.startsWith('-')) throw new Error(`Unknown notify option: ${arg}`);
      else words.push(arg);
    }
    const file = options['--file'];
    if (file ? words.length > 0 : words.length !== 1 || !words[0].trim()) {
      throw new Error('Notify requires exactly one quoted message or --file.');
    }
    return {
      descriptorPath,
      kind: 'notify',
      requestPath: '/__tessera/control/v1/current-session/notify',
      requestBody: { message: words[0], source: options['--source'] },
      ...(file ? { messageFile: file } : {}),
    };
  }

  if (commandArgs[0] === 'session' && commandArgs[1] === 'progress') {
    const command = commandArgs[2];
    const base = { descriptorPath, kind: 'session-progress', requestPath: '/__tessera/control/v1/current-session/progress' };
    if (command === 'get' && commandArgs.length === 3) return base;
    if (command !== 'update' || commandArgs.length < 5) throw new Error('Use session progress get or update --set field=value.');
    const fields = Object.create(null);
    for (let i = 3; i < commandArgs.length; i += 2) {
      const pair = /^(title|purpose|progress|stage|remaining)=([\s\S]*)$/.exec(commandArgs[i + 1] ?? '');
      if (commandArgs[i] !== '--set' || !pair || Object.hasOwn(fields, pair[1])) {
        throw new Error('Supply each progress field once as --set field=value.');
      }
      fields[pair[1]] = pair[2];
    }
    return { ...base, requestBody: fields };
  }

  if (commandArgs[0] === 'session' && commandArgs[1] === 'archive') {
    const sessionId = commandArgs[2];
    if (commandArgs.length !== 3 || !sessionId?.trim() || sessionId.startsWith('-')) {
      throw new Error('Session archive requires exactly one Session ID.');
    }
    return {
      descriptorPath,
      kind: 'session-archive',
      requestPath: `/__tessera/control/v1/sessions/${encodeURIComponent(sessionId)}/archive`,
      requestBody: {},
    };
  }
  if (commandArgs[0] === 'session' && commandArgs[1] === 'unarchive') {
    const sessionId = commandArgs[2];
    if (commandArgs.length !== 3 || !sessionId?.trim() || sessionId.startsWith('-')) {
      throw new Error('Session unarchive requires exactly one Session ID.');
    }
    return {
      descriptorPath,
      kind: 'session-unarchive',
      requestPath: `/__tessera/control/v1/sessions/${encodeURIComponent(sessionId)}/unarchive`,
      requestBody: {},
    };
  }
  if (commandArgs[0] === 'file' && (commandArgs[1] === 'open' || commandArgs[1] === 'close')) {
    const action = commandArgs[1];
    const rest = commandArgs.slice(2);
    const separator = rest.indexOf('--');
    const options = separator === -1 ? rest : rest.slice(0, separator);
    const side = action === 'open' && options.includes('--side');
    const paths = options.filter((arg) => !(side && arg === '--side'));
    if (paths.some((arg) => arg.startsWith('-')) || options.length - paths.length > 1) {
      throw new Error(`Unknown or repeated option for file ${action}.`);
    }
    if (separator !== -1) paths.push(...rest.slice(separator + 1));
    if (paths.length !== 1 || !paths[0].trim()) throw new Error(`File ${action} requires exactly one path.`);
    return {
      descriptorPath,
      kind: `file-${action}`,
      requestPath: `/__tessera/control/v1/files/${action}`,
      requestBody: { path: paths[0], ...(side ? { side } : {}) },
    };
  }
  if (commandArgs[0] === 'worktree' && (commandArgs[1] === 'archive' || commandArgs[1] === 'unarchive')) {
    const [, action, worktreeId] = commandArgs;
    if (commandArgs.length !== 3 || !worktreeId?.trim() || worktreeId.startsWith('-')) {
      throw new Error(`Worktree ${action} requires exactly one Worktree ID.`);
    }
    return {
      descriptorPath,
      kind: `worktree-${action}`,
      requestPath: `/__tessera/control/v1/worktrees/${encodeURIComponent(worktreeId)}/${action}`,
      requestBody: {},
    };
  }
  if (commandArgs[0] === 'session' && commandArgs[1] === 'search') {
    const search = parseSessionSearch(commandArgs.slice(2));
    const params = new URLSearchParams();
    if (search.query) params.set('query', search.query);
    if (search.selector?.kind === 'current') params.set('current', '1');
    if (search.selector?.kind === 'project') params.set('projectId', search.selector.projectId);
    if (search.activeOnly) params.set('archived', 'exclude');
    if (search.limit !== undefined) params.set('limit', String(search.limit));
    const queryString = params.toString();
    return {
      descriptorPath,
      kind: 'session-search',
      requestPath: `/__tessera/control/v1/sessions${queryString ? `?${queryString}` : ''}`,
    };
  }
  if (commandArgs[0] === 'session' && commandArgs[1] === 'open') {
    const sessionId = commandArgs[2];
    if (commandArgs.length !== 3 || !sessionId?.trim() || sessionId.startsWith('-')) {
      throw new Error('Session open requires exactly one Session ID.');
    }
    return {
      descriptorPath,
      kind: 'session-open',
      requestPath: `/__tessera/control/v1/sessions/${encodeURIComponent(sessionId)}/open`,
      requestBody: {},
    };
  }
  if (commandArgs[0] === 'session' && commandArgs[1] === 'rename') {
    const sessionId = commandArgs[2];
    const titleArgs = commandArgs[3] === '--' ? commandArgs.slice(4) : commandArgs.slice(3);
    const title = titleArgs[0];
    if (!sessionId?.trim() || sessionId.startsWith('-') || titleArgs.length !== 1
      || !title.trim() || (commandArgs[3] !== '--' && title.startsWith('-'))) {
      throw new Error('Session rename requires a Session ID and one quoted title; for a title starting with -, end the command with -- <title>.');
    }
    return {
      descriptorPath,
      kind: 'session-rename',
      requestPath: `/__tessera/control/v1/sessions/${encodeURIComponent(sessionId)}/rename`,
      requestBody: { title },
    };
  }
  if (commandArgs[0] === 'session' && commandArgs[1] === 'delete') {
    const sessionId = commandArgs[2];
    if (commandArgs.length !== 3 || !sessionId?.trim() || sessionId.startsWith('-')) {
      throw new Error('Session delete requires exactly one Session ID.');
    }
    return {
      descriptorPath,
      kind: 'session-delete',
      requestPath: `/__tessera/control/v1/sessions/${encodeURIComponent(sessionId)}/delete`,
      requestBody: {},
    };
  }

  if (
    commandArgs.length === 2
    && commandArgs[0] === 'project'
    && commandArgs[1] === 'list'
  ) {
    return {
      descriptorPath,
      kind: 'project-list',
      requestPath: '/__tessera/control/v1/projects',
    };
  }

  if (
    commandArgs.length >= 5
    && commandArgs[0] === 'session'
    && commandArgs[1] === 'prompt'
    && commandArgs[2]
  ) {
    return {
      descriptorPath,
      kind: 'session-prompt',
      requestPath: `/__tessera/control/v1/sessions/${encodeURIComponent(commandArgs[2])}/prompt`,
      requestBody: {},
      sessionPromptChoice: parseSessionPrompt(commandArgs.slice(3)),
    };
  }

  if (
    commandArgs.length >= 4
    && commandArgs[0] === 'session'
    && commandArgs[1] === 'send-keys'
    && commandArgs[2]
  ) {
    const keys = commandArgs.slice(3);
    const supported = new Set(['enter', 'escape', 'ctrl-c', 'up', 'down', 'left', 'right']);
    if (keys.length === 0 || !keys.every((key) => supported.has(key))) {
      throw new Error('Session keys must use only the supported names.');
    }
    return {
      descriptorPath,
      kind: 'session-send-keys',
      requestPath: `/__tessera/control/v1/sessions/${encodeURIComponent(commandArgs[2])}/keys`,
      requestBody: { keys },
    };
  }

  if (
    commandArgs.length === 3
    && commandArgs[0] === 'session'
    && commandArgs[1] === 'stop'
    && commandArgs[2]
  ) {
    return {
      descriptorPath,
      kind: 'session-stop',
      requestPath: `/__tessera/control/v1/sessions/${encodeURIComponent(commandArgs[2])}/stop`,
      requestBody: {},
    };
  }

  if (
    commandArgs.length === 3
    && commandArgs[0] === 'session'
    && commandArgs[1] === 'read'
    && commandArgs[2]
  ) {
    return {
      descriptorPath,
      kind: 'session-read',
      requestPath: `/__tessera/control/v1/sessions/${encodeURIComponent(commandArgs[2])}/read`,
    };
  }

  if (
    commandArgs.length >= 5
    && commandArgs[0] === 'session'
    && commandArgs[1] === 'wait'
    && commandArgs[2]
  ) {
    const wait = parseSessionWait(commandArgs.slice(3));
    return {
      descriptorPath,
      kind: 'session-wait',
      requestPath: `/__tessera/control/v1/sessions/${encodeURIComponent(commandArgs[2])}/wait`,
      requestBody: {
        condition: wait.condition,
        ...(wait.timeoutSeconds === undefined ? {} : { timeoutSeconds: wait.timeoutSeconds }),
      },
      waitTimeoutSeconds: wait.timeoutSeconds ?? 600,
    };
  }

  if (
    commandArgs.length === 3
    && commandArgs[0] === 'session'
    && commandArgs[1] === 'show'
    && commandArgs[2]
  ) {
    return {
      descriptorPath,
      kind: 'session-show',
      requestPath: `/__tessera/control/v1/sessions/${encodeURIComponent(commandArgs[2])}`,
    };
  }

  if (
    commandArgs.length >= 3
    && commandArgs[0] === 'session'
    && commandArgs[1] === 'list'
  ) {
    const worktreeId = parseRequiredNamedValue(commandArgs.slice(2), '--worktree', 'Worktree ID');
    return {
      descriptorPath,
      kind: 'session-list',
      requestPath: `/__tessera/control/v1/worktrees/${encodeURIComponent(worktreeId)}/sessions`,
    };
  }

  if (
    commandArgs.length >= 3
    && commandArgs[0] === 'session'
    && commandArgs[1] === 'create'
  ) {
    const creation = parseSessionCreation(commandArgs.slice(2));
    return {
      descriptorPath,
      kind: 'session-create',
      requestPath: '/__tessera/control/v1/sessions',
      requestBody: creation,
    };
  }

  if (
    commandArgs.length >= 4
    && commandArgs[0] === 'session'
    && commandArgs[1] === 'start'
    && commandArgs[2]
  ) {
    const start = parseSessionStart(commandArgs.slice(3));
    return {
      descriptorPath,
      kind: 'session-start',
      requestPath: `/__tessera/control/v1/sessions/${encodeURIComponent(commandArgs[2])}/start`,
      requestBody: {
        initialPrompt: null,
        ...(start.allowPreparationFailure ? { allowPreparationFailure: true } : {}),
      },
      promptChoice: start.promptChoice,
    };
  }

  if (
    commandArgs.length >= 3
    && commandArgs[0] === 'session'
    && commandArgs[1] === 'launch'
  ) {
    const launch = parseSessionLaunch(commandArgs.slice(2));
    return {
      descriptorPath,
      kind: 'session-launch',
      requestPath: '/__tessera/control/v1/sessions/launch',
      requestBody: {
        worktreeId: launch.worktreeId,
        provider: launch.provider,
        ...(launch.title === undefined ? {} : { title: launch.title }),
        ...(launch.model === undefined ? {} : { model: launch.model }),
        ...(launch.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: launch.reasoningEffort }),
        ...(launch.serviceTier === undefined ? {} : { serviceTier: launch.serviceTier }),
        initialPrompt: null,
        ...(launch.allowPreparationFailure ? { allowPreparationFailure: true } : {}),
      },
      promptChoice: launch.promptChoice,
    };
  }

  if (
    commandArgs.length === 3
    && commandArgs[0] === 'project'
    && commandArgs[1] === 'show'
    && commandArgs[2]
  ) {
    return {
      descriptorPath,
      kind: 'project-show',
      requestPath: `/__tessera/control/v1/projects/${encodeURIComponent(commandArgs[2])}`,
    };
  }

  if (
    commandArgs.length >= 3
    && commandArgs[0] === 'collection'
    && commandArgs[1] === 'list'
  ) {
    const selector = parseWorktreeProjectSelector(commandArgs.slice(2), 'Collection');
    return {
      descriptorPath,
      kind: 'collection-list',
      requestPath: selector.kind === 'current'
        ? '/__tessera/control/v1/collections?current=1'
        : `/__tessera/control/v1/collections?projectId=${encodeURIComponent(selector.projectId)}`,
    };
  }

  if (
    commandArgs.length >= 3
    && commandArgs[0] === 'worktree'
    && commandArgs[1] === 'move'
  ) {
    const worktreeId = commandArgs[2];
    if (!worktreeId?.trim() || worktreeId.startsWith('-')) {
      throw new Error('Worktree move requires a Worktree ID.');
    }
    const move = parseWorktreeMove(commandArgs.slice(3));
    return {
      descriptorPath,
      kind: 'worktree-move',
      requestPath: `/__tessera/control/v1/worktrees/${encodeURIComponent(worktreeId)}/move`,
      requestBody: { collectionId: move.collectionId },
    };
  }

  if (
    commandArgs.length >= 3
    && commandArgs[0] === 'worktree'
    && commandArgs[1] === 'create'
  ) {
    const creation = parseWorktreeCreation(commandArgs.slice(2));
    return {
      descriptorPath,
      kind: 'worktree-create',
      requestPath: creation.selector.kind === 'current'
        ? '/__tessera/control/v1/worktrees?current=1'
        : `/__tessera/control/v1/worktrees?projectId=${encodeURIComponent(creation.selector.projectId)}`,
      requestBody: {
        ...(creation.source.mode === 'branch-off' ? { branch: creation.branch } : {}),
        source: creation.source,
        ...(creation.title === undefined ? {} : { title: creation.title }),
        ...(creation.collectionId === undefined ? {} : { collectionId: creation.collectionId }),
      },
    };
  }

  if (
    commandArgs.length >= 3
    && commandArgs[0] === 'worktree'
    && commandArgs[1] === 'list'
  ) {
    const selector = parseWorktreeProjectSelector(commandArgs.slice(2));
    return {
      descriptorPath,
      kind: 'worktree-list',
      requestPath: selector.kind === 'current'
        ? '/__tessera/control/v1/worktrees?current=1'
        : `/__tessera/control/v1/worktrees?projectId=${encodeURIComponent(selector.projectId)}`,
    };
  }

  if (
    commandArgs.length === 3
    && commandArgs[0] === 'worktree'
    && commandArgs[1] === 'show'
    && commandArgs[2]
  ) {
    return {
      descriptorPath,
      kind: 'worktree-show',
      requestPath: `/__tessera/control/v1/worktrees/${encodeURIComponent(commandArgs[2])}`,
    };
  }

  throw new Error('Invalid Control command. Run tessera --help for usage.');
}

function parseRequiredNamedValue(args, option, label) {
  if (args.length !== 2 || args[0] !== option || !args[1] || args[1].startsWith('-')) {
    throw new Error(`${option} requires exactly one ${label}.`);
  }
  return args[1];
}

function parseSessionWait(args) {
  let condition;
  let timeoutSeconds;
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (option !== '--for' && option !== '--timeout') {
      throw new Error(`Unknown Session wait option: ${option}`);
    }
    if (seen.has(option)) throw new Error(`${option} may be supplied only once.`);
    seen.add(option);
    const value = args[index + 1];
    if (!value || value.startsWith('-')) throw new Error(`${option} requires a value.`);
    index += 1;
    if (option === '--for') {
      if (!['running', 'turn-complete', 'input-required', 'runtime-exit'].includes(value)) {
        throw new Error('--for requires a supported Session condition.');
      }
      condition = value;
    } else {
      if (!/^\d+$/.test(value)) throw new Error('--timeout requires an integer number of seconds.');
      timeoutSeconds = Number(value);
      if (timeoutSeconds < 1 || timeoutSeconds > 3600) {
        throw new Error('--timeout must be from 1 to 3600 seconds.');
      }
    }
  }
  if (!condition) throw new Error('--for requires a supported Session condition.');
  return { condition, timeoutSeconds };
}

function parseSessionSearch(args) {
  const words = [];
  let selector;
  let activeOnly = false;
  let limit;
  let positionalOnly = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (positionalOnly) {
      words.push(arg);
      continue;
    }
    if (arg === '--') {
      positionalOnly = true;
      continue;
    }
    if (arg === '--current' || arg === '--project') {
      if (selector) throw new Error('At most one of --current and --project may be supplied.');
      if (arg === '--current') {
        selector = { kind: 'current' };
        continue;
      }
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error('--project requires a Project ID.');
      selector = { kind: 'project', projectId: value };
      index += 1;
      continue;
    }
    if (arg === '--active-only') {
      if (activeOnly) throw new Error('--active-only may be supplied only once.');
      activeOnly = true;
      continue;
    }
    if (arg === '--limit') {
      if (limit !== undefined) throw new Error('--limit may be supplied only once.');
      const value = args[index + 1];
      if (!value || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100) {
        throw new Error('--limit requires an integer from 1 to 100.');
      }
      limit = Number(value);
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`Unknown Session search option: ${arg}`);
    words.push(arg);
  }
  return { query: words.join(' ').trim(), selector, activeOnly, limit };
}

function parseSessionPrompt(args) {
  if (args.length !== 2 || !['--text', '--file'].includes(args[0])) {
    throw new Error('Exactly one of --text and --file is required.');
  }
  if (args[1] === undefined) throw new Error(`${args[0]} requires a value.`);
  return { kind: args[0] === '--text' ? 'text' : 'file', value: args[1] };
}

function parseSessionCreation(args) {
  const parsed = parseSessionOptions(args, {
    promptRequired: false,
    allowed: new Set([
      '--worktree', '--provider', '--title', '--model', '--effort', '--fast', '--no-fast',
    ]),
  });
  if (!parsed.worktreeId) throw new Error('--worktree requires a Worktree ID.');
  if (!parsed.provider) throw new Error('--provider requires a provider ID.');
  return {
    worktreeId: parsed.worktreeId,
    provider: parsed.provider,
    ...(parsed.title === undefined ? {} : { title: parsed.title }),
    ...(parsed.model === undefined ? {} : { model: parsed.model }),
    ...(parsed.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: parsed.reasoningEffort }),
    ...(parsed.serviceTier === undefined ? {} : { serviceTier: parsed.serviceTier }),
  };
}

function parseSessionStart(args) {
  const parsed = parseSessionOptions(args, {
    promptRequired: true,
    allowed: new Set(['--prompt', '--prompt-file', '--no-prompt', '--allow-preparation-failure']),
  });
  return {
    promptChoice: parsed.promptChoice,
    allowPreparationFailure: parsed.allowPreparationFailure,
  };
}

function parseSessionLaunch(args) {
  const parsed = parseSessionOptions(args, { promptRequired: true });
  if (!parsed.worktreeId) throw new Error('--worktree requires a Worktree ID.');
  if (!parsed.provider) throw new Error('--provider requires a provider ID.');
  return parsed;
}

function parseSessionOptions(args, options) {
  const allowed = options.allowed ?? new Set([
    '--worktree', '--provider', '--title', '--model', '--effort', '--fast', '--no-fast',
    '--prompt', '--prompt-file', '--no-prompt',
    '--allow-preparation-failure',
  ]);
  const parsed = {
    worktreeId: '',
    provider: '',
    title: undefined,
    model: undefined,
    reasoningEffort: undefined,
    serviceTier: undefined,
    promptChoice: undefined,
    allowPreparationFailure: false,
  };
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!allowed.has(arg)) throw new Error(`Unknown Session option: ${arg}`);
    if (seen.has(arg)) throw new Error(`${arg} may be supplied only once.`);
    seen.add(arg);
    if (arg === '--no-prompt') {
      if (parsed.promptChoice) throw new Error('Exactly one initial prompt choice is required.');
      parsed.promptChoice = { kind: 'none' };
      continue;
    }
    if (arg === '--allow-preparation-failure') {
      parsed.allowPreparationFailure = true;
      continue;
    }
    if (arg === '--fast' || arg === '--no-fast') {
      if (parsed.serviceTier !== undefined) {
        throw new Error('Exactly one of --fast and --no-fast may be supplied.');
      }
      parsed.serviceTier = arg === '--fast' ? 'fast' : 'default';
      continue;
    }
    const value = args[index + 1];
    if (!value || (arg !== '--prompt' && arg !== '--prompt-file' && value.startsWith('-'))) {
      throw new Error(`${arg} requires a value.`);
    }
    index += 1;
    if (arg === '--prompt' || arg === '--prompt-file') {
      if (parsed.promptChoice) throw new Error('Exactly one initial prompt choice is required.');
      parsed.promptChoice = { kind: arg === '--prompt' ? 'text' : 'file', value };
    } else if (arg === '--worktree') {
      parsed.worktreeId = value;
    } else if (arg === '--provider') {
      parsed.provider = value;
    } else if (arg === '--title') {
      parsed.title = value;
    } else if (arg === '--model') {
      parsed.model = value;
    } else if (arg === '--effort') {
      parsed.reasoningEffort = value;
    }
  }
  if (options.promptRequired && !parsed.promptChoice) {
    throw new Error('Exactly one of --prompt, --prompt-file, and --no-prompt is required.');
  }
  return parsed;
}

async function materializePromptChoice(invocation, env) {
  if (invocation.messageFile) {
    const { messageFile } = invocation;
    try {
      invocation.requestBody.message = messageFile === '-'
        ? await readStandardInput()
        : await fs.readFile(await resolveCallerFilePath(messageFile, env), 'utf8');
    } catch {
      throw new ControlCliInputError('INPUT_NOT_ACCEPTED', 'The message could not be read.');
    }
    delete invocation.messageFile;
    return;
  }
  if (invocation.sessionPromptChoice) {
    let text;
    try {
      text = invocation.sessionPromptChoice.kind === 'text'
        ? invocation.sessionPromptChoice.value
        : invocation.sessionPromptChoice.value === '-'
          ? await readStandardInput()
          : await fs.readFile(
              await resolveCallerFilePath(invocation.sessionPromptChoice.value, env),
              'utf8',
            );
    } catch {
      throw new ControlCliInputError(
        'INPUT_NOT_ACCEPTED',
        'The Session prompt input is unavailable.',
      );
    }
    if (!text.trim()) {
      throw new ControlCliInputError('INPUT_NOT_ACCEPTED', 'The Session prompt must not be empty.');
    }
    invocation.requestBody.text = text;
    delete invocation.sessionPromptChoice;
    return;
  }
  if (!invocation.promptChoice) return;
  if (invocation.promptChoice.kind === 'none') return;
  const initialPrompt = invocation.promptChoice.kind === 'text'
    ? invocation.promptChoice.value
    : invocation.promptChoice.value === '-'
      ? await readStandardInput()
      : await fs.readFile(
          await resolveCallerFilePath(invocation.promptChoice.value, env),
          'utf8',
        );
  if (Buffer.byteLength(initialPrompt, 'utf8') > MAX_INITIAL_PROMPT_BYTES) {
    throw new ControlCliInputError(
      'INITIAL_PROMPT_TOO_LARGE',
      `The initial prompt exceeds ${MAX_INITIAL_PROMPT_BYTES.toLocaleString('en-US')} UTF-8 bytes.`,
    );
  }
  invocation.requestBody.initialPrompt = initialPrompt;
  delete invocation.promptChoice;
}

export async function resolveCallerFilePath(filePath, env = process.env, options = {}) {
  const platform = options.platform ?? process.platform;
  if (
    platform !== 'win32'
    || env.TESSERA_AGENT_ENVIRONMENT?.trim().toLowerCase() !== 'wsl'
  ) {
    return filePath;
  }

  if (path.posix.isAbsolute(filePath)) {
    const translateWslPath = options.translateWslPath ?? translateWslPathForHost;
    const translated = await translateWslPath(
      filePath,
      env.TESSERA_CLI_WSL_DISTRO?.trim() || undefined,
    );
    if (!translated || !path.win32.isAbsolute(translated)) {
      throw new ControlCliInputError(
        'INPUT_NOT_ACCEPTED',
        'The caller file path is unavailable.',
      );
    }
    return translated;
  }

  if (path.win32.isAbsolute(filePath)) return filePath;
  const callerCwd = env.TESSERA_CLI_CWD?.trim();
  if (!callerCwd || !path.win32.isAbsolute(callerCwd)) {
    throw new ControlCliInputError(
      'INPUT_NOT_ACCEPTED',
      'The caller working directory is unavailable.',
    );
  }
  return path.win32.resolve(callerCwd, filePath);
}

async function translateWslPathForHost(filePath, distroName) {
  const args = [];
  if (distroName) args.push('-d', distroName);
  args.push('-e', 'wslpath', '-w', '--', filePath);
  const { stdout } = await execFileAsync('wsl.exe', args, {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  return stdout.trim();
}

async function readStandardInput() {
  process.stdin.setEncoding('utf8');
  let value = '';
  for await (const chunk of process.stdin) value += chunk;
  return value;
}

class ControlCliInputError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function parseWorktreeCreation(args) {
  let current = false;
  let currentSeen = false;
  let projectId = '';
  let projectSeen = false;
  let branch = '';
  let branchSeen = false;
  let title;
  let titleSeen = false;
  let collectionId;
  let collectionSeen = false;
  let mode = 'branch-off';
  let modeSeen = false;
  let positionalOnly = false;
  const positionals = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!positionalOnly && arg === '--') {
      positionalOnly = true;
      continue;
    }
    if (!positionalOnly && arg === '--current') {
      if (currentSeen) throw new Error('--current may be supplied only once.');
      current = true;
      currentSeen = true;
      continue;
    }
    if (!positionalOnly && arg === '--project') {
      if (projectSeen) throw new Error('--project may be supplied only once.');
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error('--project requires a Project ID.');
      projectId = value;
      projectSeen = true;
      index += 1;
      continue;
    }
    if (!positionalOnly && (arg === '-b' || arg === '--branch')) {
      if (branchSeen) throw new Error('-b/--branch may be supplied only once.');
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error('-b/--branch requires a new branch.');
      branch = value;
      branchSeen = true;
      index += 1;
      continue;
    }
    if (!positionalOnly && arg === '--mode') {
      if (modeSeen) throw new Error('--mode may be supplied only once.');
      const value = args[index + 1];
      if (value !== 'branch-off' && value !== 'checkout-branch') {
        throw new Error('--mode requires branch-off or checkout-branch.');
      }
      mode = value;
      modeSeen = true;
      index += 1;
      continue;
    }
    if (!positionalOnly && arg === '--title') {
      if (titleSeen) throw new Error('--title may be supplied only once.');
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error('--title requires a title.');
      title = value;
      titleSeen = true;
      index += 1;
      continue;
    }
    if (!positionalOnly && arg === '--collection') {
      if (collectionSeen) throw new Error('--collection may be supplied only once.');
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error('--collection requires a Collection ID.');
      collectionId = value;
      collectionSeen = true;
      index += 1;
      continue;
    }
    if (!positionalOnly && arg.startsWith('-')) {
      throw new Error(`Unknown Worktree creation option: ${arg}`);
    }
    positionals.push(arg);
  }

  if (current === projectSeen) {
    throw new Error('Exactly one of --current and --project <project-id> is required.');
  }
  if (!branchSeen) throw new Error('-b/--branch is required.');
  if (mode === 'branch-off' && (positionals.length !== 1 || !positionals[0])) {
    throw new Error('Exactly one Worktree start point is required.');
  }
  if (mode === 'checkout-branch' && positionals.length !== 0) {
    throw new Error('checkout-branch does not accept a Worktree start point.');
  }
  return {
    selector: current ? { kind: 'current' } : { kind: 'project', projectId },
    branch,
    source: mode === 'checkout-branch'
      ? { mode, branch }
      : { mode, baseRef: positionals[0] },
    ...(title === undefined ? {} : { title }),
    ...(collectionId === undefined ? {} : { collectionId }),
  };
}

function parseWorktreeMove(args) {
  let collectionId;
  let collectionSeen = false;
  let noCollection = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--collection') {
      if (collectionSeen) throw new Error('--collection may be supplied only once.');
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error('--collection requires a Collection ID.');
      collectionId = value;
      collectionSeen = true;
      index += 1;
      continue;
    }
    if (arg === '--no-collection') {
      if (noCollection) throw new Error('--no-collection may be supplied only once.');
      noCollection = true;
      continue;
    }
    throw new Error(`Unknown Worktree move option: ${arg}`);
  }
  if (collectionSeen === noCollection) {
    throw new Error('Exactly one of --collection <collection-id> and --no-collection is required.');
  }
  return { collectionId: collectionSeen ? collectionId : null };
}

function parseWorktreeProjectSelector(args, label = 'Worktree') {
  let current = false;
  let projectId = '';
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--current') {
      if (current) throw new Error('--current may be supplied only once.');
      current = true;
      continue;
    }
    if (arg === '--project') {
      if (projectId) throw new Error('--project may be supplied only once.');
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error('--project requires a Project ID.');
      projectId = value;
      index += 1;
      continue;
    }
    throw new Error(`Unknown ${label} selector: ${arg}`);
  }
  if (current === Boolean(projectId)) {
    throw new Error('Exactly one of --current and --project <project-id> is required.');
  }
  return current ? { kind: 'current' } : { kind: 'project', projectId };
}

function withoutDescriptorSelector(argv) {
  const result = [];
  const partitioned = partitionAtOptionTerminator(argv);
  for (let index = 0; index < partitioned.before.length; index += 1) {
    const arg = partitioned.before[index];
    if (isLiteralValueOption(arg)) {
      result.push(arg);
      if (index + 1 < partitioned.before.length) {
        result.push(partitioned.before[index + 1]);
        index += 1;
      }
      continue;
    }
    if (arg === CONTROL_DESCRIPTOR_OPTION) {
      index += 1;
      continue;
    }
    if (
      arg.startsWith(`${CONTROL_DESCRIPTOR_OPTION}=`) || arg === '--json'
    ) continue;
    result.push(arg);
  }
  if (partitioned.terminated) result.push('--', ...partitioned.after);
  return result;
}

function hasGlobalOption(argv, option) {
  const args = partitionAtOptionTerminator(argv).before;
  for (let index = 0; index < args.length; index += 1) {
    if (isLiteralValueOption(args[index])) {
      index += 1;
      continue;
    }
    if (args[index] === option) return true;
  }
  return false;
}

function validateHelpInvocation(argv) {
  const args = withoutDescriptorSelector(withoutHelpOptions(argv));
  if (args[0] !== 'session' || args[1] !== 'create') return;
  parseSessionOptions(args.slice(2), {
    promptRequired: false,
    allowed: new Set([
      '--worktree', '--provider', '--title', '--model', '--effort', '--fast', '--no-fast',
    ]),
  });
}

function withoutHelpOptions(argv) {
  const result = [];
  const partitioned = partitionAtOptionTerminator(argv);
  for (let index = 0; index < partitioned.before.length; index += 1) {
    const arg = partitioned.before[index];
    if (isLiteralValueOption(arg)) {
      result.push(arg);
      if (index + 1 < partitioned.before.length) {
        result.push(partitioned.before[index + 1]);
        index += 1;
      }
      continue;
    }
    if (arg === '--help' || arg === '-h') continue;
    result.push(arg);
  }
  if (partitioned.terminated) result.push('--', ...partitioned.after);
  return result;
}

function partitionAtOptionTerminator(argv) {
  let separatorIndex = -1;
  for (let index = 0; index < argv.length; index += 1) {
    if (isLiteralValueOption(argv[index])) {
      index += 1;
      continue;
    }
    if (argv[index] === '--') {
      separatorIndex = index;
      break;
    }
  }
  return separatorIndex === -1
    ? { before: argv, after: [], terminated: false }
    : {
        before: argv.slice(0, separatorIndex),
        after: argv.slice(separatorIndex + 1),
        terminated: true,
      };
}

function isLiteralValueOption(value) {
  return value === '--set' || value === '--source' || value === '--prompt'
    || value === '--prompt-file'
    || value === '--text'
    || value === '--file';
}

async function readLiveDescriptor(descriptorPath) {
  const resolvedPath = path.resolve(descriptorPath);
  const fileStat = await fs.lstat(resolvedPath);
  const parentStat = await fs.lstat(path.dirname(resolvedPath));
  if (
    !fileStat.isFile()
    || fileStat.isSymbolicLink()
    || fileStat.size > MAX_DESCRIPTOR_BYTES
    || !parentStat.isDirectory()
    || parentStat.isSymbolicLink()
  ) {
    throw new Error('unavailable');
  }

  if (process.platform !== 'win32') {
    const currentUid = process.getuid?.();
    if (
      (fileStat.mode & 0o077) !== 0
      || (parentStat.mode & 0o077) !== 0
      || (currentUid !== undefined && (fileStat.uid !== currentUid || parentStat.uid !== currentUid))
    ) {
      throw new Error('unavailable');
    }
  }

  const value = JSON.parse(await fs.readFile(resolvedPath, 'utf8'));
  if (!isDescriptor(value) || !isProcessAlive(value.pid)) throw new Error('unavailable');
  return { ...value, origin: normalizeLoopbackOrigin(value.origin) };
}

function isDescriptor(value) {
  return value !== null
    && typeof value === 'object'
    && typeof value.runtimeId === 'string'
    && value.runtimeId.trim().length > 0
    && Number.isInteger(value.pid)
    && value.pid > 0
    && typeof value.appVersion === 'string'
    && value.appVersion.trim().length > 0
    && Number.isInteger(value.controlApiVersion)
    && value.controlApiVersion > 0
    && typeof value.origin === 'string'
    && typeof value.token === 'string'
    && /^[A-Za-z0-9_-]{43}$/.test(value.token)
    && Buffer.from(value.token, 'base64url').byteLength === 32;
}

function normalizeLoopbackOrigin(value) {
  const origin = new URL(value);
  const hostname = origin.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const ipv4 = hostname.split('.');
  const loopback = hostname === '::1'
    || (
      ipv4.length === 4
      && Number(ipv4[0]) === 127
      && ipv4.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
    );
  if (
    origin.protocol !== 'http:'
    || !loopback
    || origin.username
    || origin.password
    || origin.pathname !== '/'
    || origin.search
    || origin.hash
  ) {
    throw new Error('unavailable');
  }
  return origin.origin;
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function requestControl(descriptor, invocation, env, appVersion) {
  return new Promise((resolve, reject) => {
    const url = new URL(invocation.requestPath, descriptor.origin);
    const requestBody = invocation.requestBody === undefined
      ? null
      : JSON.stringify(invocation.requestBody);
    const headers = {
      authorization: `Bearer ${descriptor.token}`,
      'x-tessera-runtime-id': descriptor.runtimeId,
      'x-tessera-control-version': String(CONTROL_API_VERSION),
      'x-tessera-app-version': appVersion,
      'x-tessera-agent-environment': callerAgentEnvironment(env),
    };
    if (requestBody !== null) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(requestBody));
    }
    copyCallerHeader(headers, 'x-tessera-caller-project-id', env.TESSERA_PROJECT_ID);
    copyCallerHeader(headers, 'x-tessera-caller-session-id', env.TESSERA_SESSION_ID);
    copyCallerHeader(headers, 'x-tessera-caller-worktree-id', env.TESSERA_WORKTREE_ID);
    // Claude background conversations inherit another Session's TESSERA_SESSION_ID.
    copyCallerHeader(headers, 'x-tessera-caller-conversation-id', env.CLAUDE_CODE_SESSION_ID);

    const request = http.request(url, {
      headers,
      method: requestBody === null ? 'GET' : 'POST',
    }, (response) => {
      let body = '';
      let bytes = 0;
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > MAX_RESPONSE_BYTES) {
          request.destroy(new Error('response too large'));
          return;
        }
        body += chunk;
      });
      response.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.setTimeout(
      invocation.kind === 'session-wait'
        ? (invocation.waitTimeoutSeconds + 5) * 1_000
        : requestBody === null ? REQUEST_TIMEOUT_MS : MUTATION_REQUEST_TIMEOUT_MS,
      () => request.destroy(new Error('timeout')),
    );
    request.on('error', reject);
    if (requestBody !== null) request.write(requestBody);
    request.end();
  });
}

function callerAgentEnvironment(env) {
  if (env.TESSERA_AGENT_ENVIRONMENT === 'wsl') return 'wsl';
  if (env.TESSERA_AGENT_ENVIRONMENT === 'native') return 'native';
  return env.WSL_DISTRO_NAME || env.WSL_INTEROP ? 'wsl' : 'native';
}

function copyCallerHeader(headers, name, value) {
  const trimmed = value?.trim();
  if (trimmed) headers[name] = trimmed;
}

function isControlEnvelope(value) {
  if (!value || typeof value !== 'object' || value.apiVersion !== CONTROL_API_VERSION) return false;
  if (value.ok === true) return Object.hasOwn(value, 'data');
  return value.ok === false
    && value.error
    && typeof value.error === 'object'
    && typeof value.error.code === 'string'
    && typeof value.error.message === 'string'
    && value.error.details
    && typeof value.error.details === 'object';
}

const INVALID_SUCCESS_DATA = Symbol('invalid-success-data');

function validateSuccessData(kind, data) {
  if (kind === 'collection-list') {
    if (!isRecord(data) || !isNonEmptyString(data.projectId) || !Array.isArray(data.collections)) {
      return INVALID_SUCCESS_DATA;
    }
    const collections = data.collections.map((collection) => (
      isRecord(collection)
      && isNonEmptyString(collection.collectionId)
      && typeof collection.label === 'string'
      && typeof collection.color === 'string'
        ? {
            collectionId: collection.collectionId,
            label: collection.label,
            color: collection.color,
          }
        : null
    ));
    return collections.some((collection) => collection === null)
      ? INVALID_SUCCESS_DATA
      : { projectId: data.projectId, collections };
  }
  if (kind === 'worktree-move') {
    if (!isRecord(data) || !isNonEmptyString(data.worktreeId)
      || !(data.collectionId === null || isNonEmptyString(data.collectionId))) {
      return INVALID_SUCCESS_DATA;
    }
    return { worktreeId: data.worktreeId, collectionId: data.collectionId };
  }
  if (kind === 'notify') {
    if (!isRecord(data) || !(data.sessionId === null || isNonEmptyString(data.sessionId)) || data.sent !== true) return INVALID_SUCCESS_DATA;
    return { sessionId: data.sessionId, sent: true };
  }
  if (kind === 'session-progress') {
    if (!isRecord(data) || !isNonEmptyString(data.sessionId) || typeof data.title !== 'string' ||
        typeof data.titlePinned !== 'boolean') return INVALID_SUCCESS_DATA;
    const card = data.card;
    if (card !== null && (!isRecord(card) || typeof card.sampled !== 'boolean' ||
        !['title', 'purpose', 'progress', 'stage', 'remaining', 'updatedAt'].every(key => typeof card[key] === 'string'))) {
      return INVALID_SUCCESS_DATA;
    }
    return { sessionId: data.sessionId, title: data.title, titlePinned: data.titlePinned, card };
  }
  if (kind === 'session-archive') {
    if (!isRecord(data) || !isNonEmptyString(data.sessionId)
      || data.archived !== true || data.worktreeRemoved !== false) return INVALID_SUCCESS_DATA;
    return { sessionId: data.sessionId, archived: true, worktreeRemoved: false };
  }
  if (kind === 'file-open' || kind === 'file-close') {
    const placements = kind === 'file-open' ? ['side', 'tab'] : [null];
    if (!isRecord(data) || !isNonEmptyString(data.path) || !placements.includes(data.placement)) {
      return INVALID_SUCCESS_DATA;
    }
    return { path: data.path, placement: data.placement };
  }
  if (kind === 'session-unarchive') {
    if (!isRecord(data) || !isNonEmptyString(data.sessionId) || data.archived !== false) return INVALID_SUCCESS_DATA;
    return { sessionId: data.sessionId, archived: false };
  }
  if (kind === 'worktree-archive' || kind === 'worktree-unarchive') {
    if (!isRecord(data) || !isNonEmptyString(data.worktreeId)
      || data.archived !== (kind === 'worktree-archive')) return INVALID_SUCCESS_DATA;
    return { worktreeId: data.worktreeId, archived: data.archived };
  }
  if (kind === 'session-delete') {
    if (!isRecord(data) || !isNonEmptyString(data.sessionId)
      || data.deleted !== true || data.worktreeRemoved !== false) return INVALID_SUCCESS_DATA;
    return { sessionId: data.sessionId, deleted: true, worktreeRemoved: false };
  }
  if (kind === 'session-search') {
    if (
      !isRecord(data)
      || !Array.isArray(data.sessions)
      || !Number.isInteger(data.total)
      || typeof data.truncated !== 'boolean'
    ) return INVALID_SUCCESS_DATA;
    const sessions = data.sessions.map(parseSessionSearchResult);
    return sessions.some((session) => session === null)
      ? INVALID_SUCCESS_DATA
      : { sessions, total: data.total, truncated: data.truncated };
  }
  if (kind === 'session-open') {
    if (!isRecord(data) || !isNonEmptyString(data.sessionId) || data.opened !== true
      || !Number.isInteger(data.openedClients) || data.openedClients < 1) return INVALID_SUCCESS_DATA;
    return { sessionId: data.sessionId, opened: true, openedClients: data.openedClients };
  }
  if (kind === 'session-rename') {
    if (!isRecord(data) || !isNonEmptyString(data.sessionId) || !isNonEmptyString(data.title)) {
      return INVALID_SUCCESS_DATA;
    }
    return { sessionId: data.sessionId, title: data.title };
  }
  if (kind === 'session-list') {
    if (!isRecord(data) || !Array.isArray(data.sessions)) return INVALID_SUCCESS_DATA;
    const sessions = data.sessions.map(parsePublicSessionDto);
    return sessions.some((session) => session === null)
      ? INVALID_SUCCESS_DATA
      : { sessions };
  }
  if (kind === 'session-show' || kind === 'session-create') {
    return parsePublicSessionDto(data) ?? INVALID_SUCCESS_DATA;
  }
  if (kind === 'session-start' || kind === 'session-launch') {
    if (!isRecord(data) || !isNonEmptyString(data.terminalId)) return INVALID_SUCCESS_DATA;
    const session = parsePublicSessionDto(data.session);
    return session
      ? { session, terminalId: data.terminalId }
      : INVALID_SUCCESS_DATA;
  }
  if (
    kind === 'session-read'
    || kind === 'session-wait'
    || kind === 'session-prompt'
    || kind === 'session-send-keys'
    || kind === 'session-stop'
  ) {
    return parseSessionSnapshot(data) ?? INVALID_SUCCESS_DATA;
  }
  return data;
}

function parsePublicSessionDto(value) {
  if (!isRecord(value)) return null;
  const fields = ['sessionId', 'worktreeId', 'projectId', 'title', 'provider', 'updatedAt'];
  if (!fields.every((field) => isNonEmptyString(value[field]))) return null;
  if (value.model !== undefined && !isNonEmptyString(value.model)) return null;
  if (value.reasoningEffort !== undefined && !isNonEmptyString(value.reasoningEffort)) return null;
  if (value.serviceTier !== undefined && !isNonEmptyString(value.serviceTier)) return null;
  return {
    ...Object.fromEntries(fields.map((field) => [field, value[field]])),
    ...(value.model === undefined ? {} : { model: value.model }),
    ...(value.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: value.reasoningEffort }),
    ...(value.serviceTier === undefined ? {} : { serviceTier: value.serviceTier }),
  };
}

function parseSessionSearchResult(value) {
  if (!isRecord(value)) return null;
  const required = ['sessionId', 'title', 'provider', 'createdAt', 'updatedAt'];
  const nullable = [
    'projectId', 'projectName', 'worktreeId', 'worktreeTitle', 'branch',
    'providerSessionId', 'transcriptPath',
  ];
  if (
    !required.every((field) => typeof value[field] === 'string')
    || !nullable.every((field) => value[field] === null || typeof value[field] === 'string')
    || (value.kind !== 'chat' && value.kind !== 'terminal')
    || typeof value.archived !== 'boolean'
  ) return null;
  return {
    ...Object.fromEntries([...required, ...nullable].map((field) => [field, value[field]])),
    kind: value.kind,
    archived: value.archived,
  };
}

function parseSessionSnapshot(value) {
  if (!isRecord(value)) return null;
  const validNullableDimension = (dimension) => dimension === null
    || (Number.isInteger(dimension) && dimension > 0);
  const validRuntimeState = [
    'starting', 'idle', 'running', 'input-required', 'turn-complete', 'exited',
  ].includes(value.runtimeState);
  const dimensionsAreConsistent = (value.cols === null && value.rows === null)
    || (Number.isInteger(value.cols) && value.cols > 0
      && Number.isInteger(value.rows) && value.rows > 0);
  if (
    typeof value.screen !== 'string'
    || !validNullableDimension(value.cols)
    || !validNullableDimension(value.rows)
    || !dimensionsAreConsistent
    || typeof value.alternateScreen !== 'boolean'
    || !Number.isInteger(value.outputSequence)
    || value.outputSequence < 0
    || !(value.terminalId === null || isNonEmptyString(value.terminalId))
    || !validRuntimeState
    || !(value.stateAt === null || (Number.isFinite(value.stateAt) && value.stateAt >= 0))
    || !(value.lifecyclePreview === undefined || typeof value.lifecyclePreview === 'string')
  ) return null;
  return {
    screen: value.screen,
    cols: value.cols,
    rows: value.rows,
    alternateScreen: value.alternateScreen,
    outputSequence: value.outputSequence,
    terminalId: value.terminalId,
    runtimeState: value.runtimeState,
    stateAt: value.stateAt,
    ...(value.lifecyclePreview === undefined ? {} : { lifecyclePreview: value.lifecyclePreview }),
  };
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function writeFailure(json, exitCode, code, message, details = {}) {
  return writeEnvelope(json, {
    ok: false,
    apiVersion: CONTROL_API_VERSION,
    error: { code, message, details },
  }, exitCode);
}

function writeEnvelope(json, envelope, exitCode, kind) {
  if (json) {
    process.stdout.write(`${JSON.stringify(envelope)}\n`);
  } else if (!envelope.ok) {
    process.stderr.write(`error: ${envelope.error.message}\n`);
  } else {
    writeHumanSuccess(kind, envelope.data);
  }
  return exitCode;
}

function writeHumanSuccess(kind, data) {
  if (kind === 'session-archive') {
    process.stdout.write(`Archived Session ${data.sessionId}\n`);
    return;
  }
  if (kind === 'file-open' || kind === 'file-close') {
    process.stdout.write(data.placement === null
      ? `Closed ${data.path}\n`
      : `Opened ${data.path} ${data.placement === 'side' ? 'beside the Session' : 'in a tab'}\n`);
    return;
  }
  if (kind === 'session-unarchive') {
    process.stdout.write(`Restored Session ${data.sessionId}\n`);
    return;
  }
  if (kind === 'worktree-archive' || kind === 'worktree-unarchive') {
    process.stdout.write(`${data.archived ? 'Archived' : 'Restored'} Worktree ${data.worktreeId}\n`);
    return;
  }
  if (kind === 'session-delete') {
    process.stdout.write(`Deleted Session ${data.sessionId}\n`);
    return;
  }
  if (kind === 'status') {
    process.stdout.write(
      `Connected to Tessera ${data.appVersion} (Control v${data.controlVersion}, instance ${data.instanceId})\n`,
    );
    return;
  }
  if (kind === 'project-list') {
    for (const project of data.projects) {
      process.stdout.write(`${project.id}\t${project.displayName}\t${project.path}\t${project.visible ? 'visible' : 'hidden'}\n`);
    }
    return;
  }
  if (kind === 'project-show') {
    process.stdout.write(`${data.displayName}\n${data.id}\n${data.path}\n${data.visible ? 'visible' : 'hidden'}\n`);
    return;
  }
  if (kind === 'worktree-list') {
    for (const worktree of data.worktrees) {
      process.stdout.write(`${worktree.worktreeId}\t${worktree.title}\t${worktree.branch ?? ''}\t${worktree.path ?? ''}\n`);
    }
    return;
  }
  if (kind === 'worktree-show') {
    process.stdout.write(`${data.title}\n${data.worktreeId}\n${data.branch ?? ''}\n${data.path ?? ''}\n`);
    return;
  }
  if (kind === 'worktree-create') {
    process.stdout.write(`${data.worktreeId}\n${data.title}\n${data.branch}\n${data.path}\n`);
    return;
  }
  if (kind === 'worktree-move') {
    process.stdout.write(data.collectionId === null
      ? `Removed Worktree ${data.worktreeId} from its Collection\n`
      : `Moved Worktree ${data.worktreeId} to Collection ${data.collectionId}\n`);
    return;
  }
  if (kind === 'collection-list') {
    for (const collection of data.collections) {
      process.stdout.write(`${collection.collectionId}\t${collection.label}\t${collection.color}\n`);
    }
    return;
  }
  if (kind === 'session-list') {
    for (const session of data.sessions) {
      process.stdout.write(`${session.sessionId}\t${session.title}\t${session.provider}\n`);
    }
    return;
  }
  if (kind === 'session-show' || kind === 'session-create') {
    process.stdout.write(`${data.sessionId}\n${data.title}\n${data.provider}\n`);
    return;
  }
  if (kind === 'session-search') {
    if (data.total === 0) {
      process.stdout.write('No Sessions matched.\n');
      return;
    }
    for (const session of data.sessions) {
      process.stdout.write(`${[
        session.sessionId,
        session.title,
        session.projectName ?? '',
        session.branch ?? '',
        session.provider,
        session.archived ? 'archived' : 'active',
        session.updatedAt,
      ].join('\t')}\n`);
    }
    if (data.truncated) {
      process.stdout.write(`(${data.sessions.length} of ${data.total} matches shown)\n`);
    }
    return;
  }
  if (kind === 'session-open') {
    process.stdout.write(`Opened Session ${data.sessionId}\n`);
    return;
  }
  if (kind === 'notify') {
    process.stdout.write('Sent to the user\'s chat with the Master.\n');
    return;
  }
  if (kind === 'session-progress') {
    process.stdout.write(`${data.title}\n`);
    if (!data.card) process.stdout.write('No saved progress card.\n');
    else for (const key of ['purpose', 'progress', 'stage', 'remaining']) {
      if (data.card[key]) process.stdout.write(`${key}: ${data.card[key]}\n`);
    }
    return;
  }
  if (kind === 'session-rename') {
    process.stdout.write(`Renamed Session ${data.sessionId} to ${data.title}\n`);
    return;
  }
  if (kind === 'session-start' || kind === 'session-launch') {
    process.stdout.write(`${data.session.sessionId}\n${data.terminalId}\n`);
    return;
  }
  if (
    kind === 'session-read'
    || kind === 'session-wait'
    || kind === 'session-prompt'
    || kind === 'session-send-keys'
    || kind === 'session-stop'
  ) {
    process.stdout.write(
      `${data.runtimeState}\t${data.terminalId ?? ''}\t${data.cols ?? ''}x${data.rows ?? ''}\tseq ${data.outputSequence}\n${data.screen}${data.screen ? '\n' : ''}`,
    );
  }
}
