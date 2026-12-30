import type { DetectedAgent, Detector } from '../adapter.ts';
import {
  envValue,
  findExecutable,
  pathsOf,
  versionOf,
  type DetectorSystem,
  type ExecutableLookupSystem,
} from '../shared/detector-system.ts';

/** Environment variable that moves Claude Code's whole `~/.claude` folder elsewhere. */
const CLAUDE_CONFIG_DIR_ENV = 'CLAUDE_CONFIG_DIR';

/** The npm package that installs the `claude` command. */
const CLAUDE_NPM_PACKAGE = '@anthropic-ai/claude-code';

/** `CLAUDE_CONFIG_DIR` when set, else `~/.claude` (`%USERPROFILE%\.claude` on Windows). */
export function claudeConfigDir(
  system: Pick<DetectorSystem, 'platform' | 'homedir' | 'env'>,
): string {
  const path = pathsOf(system.platform);
  const configured = envValue(system, CLAUDE_CONFIG_DIR_ENV)?.trim();
  if (configured) return path.resolve(configured);
  return path.join(system.homedir, '.claude');
}

/**
 * The `claude` command the user's shell would run: the first match on PATH, then the
 * native installer's folder (`~/.local/bin`), which some shells leave off PATH.
 */
export function findClaudeExecutable(system: ExecutableLookupSystem): Promise<string | null> {
  return findExecutable(system, 'claude');
}

/**
 * Is Claude Code on this PC (T24)? Yes when the `claude` command is found or its config
 * folder exists: a folder alone still holds a setup worth pushing, and pulling into it
 * works before Claude Code is installed.
 */
export function createClaudeCodeDetector(system: DetectorSystem): Detector {
  return {
    async detect(): Promise<DetectedAgent> {
      const baseDir = claudeConfigDir(system);
      const [hasFolder, executable] = await Promise.all([
        system.isDirectory(baseDir),
        findClaudeExecutable(system),
      ]);
      if (!hasFolder && executable === null) {
        return { installed: false, baseDir: null, version: null };
      }
      return {
        installed: true,
        baseDir,
        version:
          executable === null ? null : await versionOf(system, executable, [CLAUDE_NPM_PACKAGE]),
      };
    },
  };
}
