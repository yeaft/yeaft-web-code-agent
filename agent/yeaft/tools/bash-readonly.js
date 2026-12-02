/**
 * bash-readonly.js — Conservative, fail-closed read-only shell command classifier.
 *
 * Used exclusively to decide whether a foreground Bash tool call is safe to run
 * concurrently with other read-only / concurrency-safe tool calls in the same
 * provider batch. Any unrecognized syntax, redirection, substitution, subshell,
 * or non-allowlisted command returns `false` (serialized barrier).
 */

const UNCONDITIONAL_READONLY_COMMANDS = new Set([
  'pwd', 'whoami', 'id', 'uname', 'hostname', 'nproc', 'uptime',
  'df', 'du', 'free', 'ps', 'ss', 'netstat', 'lscpu', 'lsblk',
  'env', 'printenv', 'which', 'type',
  'ls', 'dir', 'tree', 'stat', 'file', 'realpath', 'readlink', 'dirname', 'basename',
  'cat', 'head', 'wc', 'nl', 'tac', 'rev', 'cut', 'tr', 'uniq', 'comm', 'diff', 'cmp',
  'rg', 'grep', 'egrep', 'fgrep', 'ag',
  'od', 'hexdump', 'strings', 'nm', 'readelf', 'objdump', 'ldd',
  'sha256sum', 'sha1sum', 'md5sum', 'cksum',
  'echo', 'printf', 'true', 'false', 'test', '[', 'jq',
]);

const GIT_READONLY_SUBCOMMANDS = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'describe',
  'ls-files', 'ls-tree', 'blame', 'shortlog', 'cat-file',
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set(['-C', '--git-dir', '--work-tree']);
const GIT_GLOBAL_BOOL_FLAGS = new Set(['--no-pager', '--bare', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs']);
const GIT_BRANCH_READONLY_FLAGS = new Set(['--show-current', '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--list', '--no-color', '--color']);

const FIND_FORBIDDEN_FLAGS = new Set([
  '-delete', '-exec', '-execdir', '-ok', '-okdir',
  '-fprint', '-fprint0', '-fprintf', '-fls',
]);

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SAFE_SED_PRINT_SCRIPT_RE = /^[0-9$]+(?:,[0-9$]+)?p$/;

/**
 * Tokenize a single-line POSIX shell command into pipeline/list segments while
 * rejecting any write redirection, command/process substitution, subshell,
 * background operator, or malformed quoting.
 *
 * @param {string} command
 * @returns {string[][] | null}
 */
function parseSafeSegments(command) {
  if (typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;

  const segments = [];
  let current = [];
  let token = '';
  let hasToken = false;
  let quote = null; // null | "'" | '"'

  const flushToken = () => {
    if (hasToken) {
      current.push(token);
      token = '';
      hasToken = false;
    }
  };

  const flushSegment = () => {
    flushToken();
    if (current.length === 0) return false;
    segments.push(current);
    current = [];
    return true;
  };

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    const next = trimmed[i + 1] || '';

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === '\\') {
        if (i + 1 >= trimmed.length) return null;
        token += trimmed[i + 1];
        i += 1;
        continue;
      }
      // Reject command substitution inside double quotes.
      if (ch === '`' || (ch === '$' && next === '(')) return null;
      token += ch;
      continue;
    }

    // Unquoted mode
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (ch === '\\') {
      if (i + 1 >= trimmed.length) return null;
      token += trimmed[i + 1];
      hasToken = true;
      i += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }

    // Reject command substitution, process substitution, subshells, brace groups.
    if (ch === '`' || ch === '(' || ch === ')' || ch === '{' || ch === '}') return null;
    if (ch === '$' && next === '(') return null;

    // Allow only explicit, harmless fd redirections: `2>&1`, `2>/dev/null`, `1>/dev/null`.
    if (ch === '2' || ch === '1') {
      const rest = trimmed.slice(i);
      if (!hasToken && rest.startsWith('2>&1') && (!rest[4] || /[\s;|&]/.test(rest[4]))) {
        i += 3;
        continue;
      }
      if (!hasToken && (rest.startsWith('2>/dev/null') || rest.startsWith('1>/dev/null'))) {
        const end = rest[11];
        if (!end || /[\s;|&]/.test(end)) {
          i += 10;
          continue;
        }
      }
    }

    // Reject all other input/output redirections.
    if (ch === '>' || ch === '<') return null;

    // Segment separators: `&&`, `||`, `|`, `;`
    if (ch === '&') {
      if (next !== '&') return null; // Reject background `&` or `&>`
      if (!flushSegment()) return null;
      i += 1;
      continue;
    }

    if (ch === '|') {
      if (!flushSegment()) return null;
      if (next === '|') i += 1;
      continue;
    }

    if (ch === ';') {
      if (!flushSegment()) return null;
      continue;
    }

    token += ch;
    hasToken = true;
  }

  if (quote !== null) return null;
  if (!flushSegment()) return null;
  return segments;
}

function baseCommandName(raw) {
  if (!raw || typeof raw !== 'string') return '';
  if (raw.includes('/')) {
    const parts = raw.split('/');
    return parts[parts.length - 1] || '';
  }
  return raw;
}

function isSafeGitSegment(args) {
  let idx = 0;
  while (idx < args.length) {
    const arg = args[idx];
    if (arg === '-c' || arg.startsWith('-c') || arg === '--config-env' || arg.startsWith('--config-env=')
        || arg === '--exec-path' || arg.startsWith('--exec-path=')) {
      return false;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      if (idx + 1 >= args.length) return false;
      idx += 2;
      continue;
    }
    if (arg.startsWith('--git-dir=') || arg.startsWith('--work-tree=') || GIT_GLOBAL_BOOL_FLAGS.has(arg)) {
      idx += 1;
      continue;
    }
    if (arg.startsWith('-')) return false;
    break;
  }

  if (idx >= args.length) return false;
  const subcommand = args[idx];
  const rest = args.slice(idx + 1);

  for (const arg of rest) {
    if (arg === '-o' || arg === '--output' || arg.startsWith('--output=') || arg === '--ext-diff') {
      return false;
    }
  }

  if (GIT_READONLY_SUBCOMMANDS.has(subcommand)) return true;

  if (subcommand === 'branch') {
    return rest.every(arg => GIT_BRANCH_READONLY_FLAGS.has(arg));
  }

  return false;
}

function isSafeFindSegment(args) {
  for (const arg of args) {
    if (FIND_FORBIDDEN_FLAGS.has(arg)) return false;
  }
  return true;
}

function isSafeFdSegment(args) {
  for (const arg of args) {
    if (arg === '-x' || arg === '-X' || arg === '--exec' || arg === '--exec-batch'
        || arg.startsWith('--exec=') || arg.startsWith('--exec-batch=')) {
      return false;
    }
    if (/^-[^-]*[xX]/.test(arg)) return false;
  }
  return true;
}

function isSafeDateSegment(args) {
  for (const arg of args) {
    if (arg === '-s' || arg === '--set' || arg.startsWith('--set=')) return false;
    if (/^-[^-]*s/.test(arg)) return false;
  }
  return true;
}

function isSafeSortSegment(args) {
  for (const arg of args) {
    if (arg === '-o' || arg === '--output' || arg.startsWith('--output=')) return false;
    // Short combined flag containing `o` (e.g. `-uo`) writes to a file.
    if (/^-[^-]*o/.test(arg)) return false;
  }
  return true;
}

function isSafeTailSegment(args) {
  for (const arg of args) {
    if (arg === '-f' || arg === '-F' || arg === '--follow' || arg.startsWith('--follow=')) return false;
    if (/^-[^-]*[fF]/.test(arg)) return false;
  }
  return true;
}

function isSafeSedSegment(args) {
  // Only allow `sed -n '<range>p' [file...]` to prevent `-i`, `w`, `e`, or script files.
  if (args.length < 2 || args[0] !== '-n') return false;
  if (!SAFE_SED_PRINT_SCRIPT_RE.test(args[1])) return false;
  for (let i = 2; i < args.length; i += 1) {
    if (args[i].startsWith('-')) return false;
  }
  return true;
}

function isSafeCommandBuiltinSegment(args) {
  // Only allow `command -v <name...>` or `command -V <name...>`
  if (args.length < 2) return false;
  if (args[0] !== '-v' && args[0] !== '-V') return false;
  return args.slice(1).every(arg => !arg.startsWith('-'));
}

function isSafeSegment(tokens) {
  let idx = 0;
  // Strip leading `KEY=VALUE` env assignments.
  while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx])) {
    idx += 1;
  }
  if (idx >= tokens.length) return false;

  const cmd = baseCommandName(tokens[idx]);
  const args = tokens.slice(idx + 1);

  if (UNCONDITIONAL_READONLY_COMMANDS.has(cmd)) {
    if (cmd === 'env' && args.length > 0) return false;
    return true;
  }
  if (cmd === 'sort') return isSafeSortSegment(args);
  if (cmd === 'tail') return isSafeTailSegment(args);
  if (cmd === 'git') return isSafeGitSegment(args);
  if (cmd === 'find') return isSafeFindSegment(args);
  if (cmd === 'fd') return isSafeFdSegment(args);
  if (cmd === 'date') return isSafeDateSegment(args);
  if (cmd === 'sed') return isSafeSedSegment(args);
  if (cmd === 'command') return isSafeCommandBuiltinSegment(args);

  return false;
}

/**
 * Return `true` only when `command` is proven to be a single-line, side-effect-free
 * read-only shell command safe for concurrent execution within a tool batch.
 *
 * @param {unknown} command
 * @returns {boolean}
 */
export function isSafeReadOnlyBashCommand(command) {
  const segments = parseSafeSegments(command);
  if (!segments || segments.length === 0) return false;
  return segments.every(isSafeSegment);
}
