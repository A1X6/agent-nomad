import { win32 } from 'node:path';

import { runProgram } from '../../system/run-program.ts';

/**
 * Runs a program found on this PC (`claude`, `npm`) with arguments in a folder;
 * project-scope plugin installs write there.
 */
export interface ProgramCli {
  run(
    args: readonly string[],
    cwd: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

type RunResult = Awaited<ReturnType<ProgramCli['run']>>;

/** Starts a program without a shell (Node's `execFile`); `verbatim`: no quoting on Windows. */
export type StartProgram = (
  file: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly timeoutMs: number;
    readonly verbatim: boolean;
  },
) => Promise<RunResult>;

/** The most a program may print, e.g. a long chat OpenCode exports. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const startProgram: StartProgram = async (file, args, options) => {
  const { exitCode, stdout, stderr } = await runProgram(file, args, {
    ...options,
    maxBuffer: MAX_OUTPUT_BYTES,
  });
  return { exitCode, stdout, stderr };
};

/** Windows launchers npm creates; they need `cmd.exe` to run. */
const SHIMS = new Set(['.cmd', '.bat']);
/**
 * What cmd.exe acts on in an argument, and any white space but a plain space. A space is
 * fine: such an argument is quoted, as a local marketplace folder like `C:\My Plugins` needs.
 */
const CMD_UNSAFE = /["&|<>^%!\p{Cc}]|[^\S ]/u;

/**
 * One argument on the cmd.exe line: as it is, or in quotes when it holds a space. Inside the
 * quotes only a backslash right before the closing quote means something (to the program's
 * argument parser), so trailing backslashes are doubled.
 */
const cmdArgument = (arg: string) =>
  arg.includes(' ') ? `"${arg.replace(/(\\+)$/, '$1$1')}"` : arg;

/** What cmd.exe still acts on inside the quotes around the launcher's path. */
const CMD_UNSAFE_PATH = /["%!\p{Cc}]/u;

/**
 * A real program such as `claude` or `npm`. Arguments come from a validated manifest. On Windows a
 * `.cmd` launcher runs through `cmd.exe` with one command line passed as written (Node would
 * escape the quotes in it): an argument with a space is quoted, and arguments cmd.exe would
 * read differently are refused.
 */
export function createProgramCli(
  programPath: string,
  system: {
    readonly platform: NodeJS.Platform;
    readonly env: Readonly<Record<string, string | undefined>>;
  },
  options: { readonly timeoutMs?: number; readonly start?: StartProgram } = {},
): ProgramCli {
  const shim = system.platform === 'win32' && SHIMS.has(win32.extname(programPath).toLowerCase());
  const start = options.start ?? startProgram;
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  return {
    run(args, cwd) {
      const common = { cwd, env: system.env, timeoutMs };
      if (!shim) return start(programPath, args, { ...common, verbatim: false });
      if (
        CMD_UNSAFE_PATH.test(programPath) ||
        args.some((arg) => arg === '' || CMD_UNSAFE.test(arg))
      ) {
        return Promise.resolve({
          exitCode: 1,
          stdout: '',
          stderr: 'Unsafe characters for cmd.exe',
        });
      }
      // `/s`: cmd.exe drops the outer quotes and runs the rest exactly as written.
      const line = `"${[`"${programPath}"`, ...args.map(cmdArgument)].join(' ')}"`;
      return start('cmd.exe', ['/d', '/s', '/c', line], { ...common, verbatim: true });
    },
  };
}
