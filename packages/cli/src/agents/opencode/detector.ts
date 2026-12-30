import type { DetectedAgent, Detector } from '../adapter.ts';
import {
  envValue,
  findExecutable,
  pathsOf,
  versionOf,
  type DetectorSystem,
  type ExecutableLookupSystem,
} from '../shared/detector-system.ts';

/** The npm packages that install the `opencode` command: version 2's, then version 1's. */
const OPENCODE_NPM_PACKAGES = ['@opencode/cli', 'opencode-ai'];

/**
 * OpenCode's config folder: `opencode/` in `XDG_CONFIG_HOME`, else in `~/.config`, on Windows too
 * (`opencode debug paths`, 2.7.0).
 */
export function opencodeConfigDir(
  system: Pick<DetectorSystem, 'platform' | 'homedir' | 'env'>,
): string {
  const path = pathsOf(system.platform);
  const configured = envValue(system, 'XDG_CONFIG_HOME')?.trim();
  const config =
    configured !== undefined && path.isAbsolute(configured)
      ? configured
      : path.join(system.homedir, '.config');
  return path.join(config, 'opencode');
}

/** The `opencode` command: on PATH, else where its own installer puts it. */
export const findOpencodeExecutable = (system: ExecutableLookupSystem): Promise<string | null> =>
  findExecutable(system, 'opencode', [
    pathsOf(system.platform).join(system.homedir, '.opencode', 'bin'),
  ]);

/** OpenCode is on this PC when its command is found or its config folder exists. */
export function createOpencodeDetector(system: DetectorSystem): Detector {
  return {
    async detect(): Promise<DetectedAgent> {
      const baseDir = opencodeConfigDir(system);
      const [hasFolder, executable] = await Promise.all([
        system.isDirectory(baseDir),
        findOpencodeExecutable(system),
      ]);
      if (!hasFolder && executable === null) {
        return { installed: false, baseDir: null, version: null };
      }
      return {
        installed: true,
        baseDir,
        version:
          executable === null ? null : await versionOf(system, executable, OPENCODE_NPM_PACKAGES),
      };
    },
  };
}
