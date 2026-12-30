import type { DetectedAgent, Detector } from '../adapter.ts';
import {
  envValue,
  findExecutable,
  pathsOf,
  versionOf,
  type DetectorSystem,
  type ExecutableLookupSystem,
} from '../shared/detector-system.ts';

const CODEX_NPM_PACKAGES = ['@openai/codex'];

/** Codex's folder: `CODEX_HOME`, else `~/.codex` (its environment variables page). */
export function codexHome(system: Pick<DetectorSystem, 'platform' | 'homedir' | 'env'>): string {
  const path = pathsOf(system.platform);
  const configured = envValue(system, 'CODEX_HOME')?.trim();
  return configured !== undefined && path.isAbsolute(configured)
    ? path.normalize(configured)
    : path.join(system.homedir, '.codex');
}

/** The `codex` command: on PATH, else where its own installer puts it. */
export function findCodexExecutable(system: ExecutableLookupSystem): Promise<string | null> {
  const path = pathsOf(system.platform);
  const local = envValue(system, 'LOCALAPPDATA') ?? path.join(system.homedir, 'AppData', 'Local');
  return findExecutable(system, 'codex', [
    system.platform === 'win32'
      ? path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin')
      : path.join(system.homedir, '.local', 'bin'),
  ]);
}

/** Codex is on this PC when its command is found or its folder exists. */
export function createCodexDetector(system: DetectorSystem): Detector {
  return {
    async detect(): Promise<DetectedAgent> {
      const baseDir = codexHome(system);
      const [hasFolder, executable] = await Promise.all([
        system.isDirectory(baseDir),
        findCodexExecutable(system),
      ]);
      if (!hasFolder && executable === null) {
        return { installed: false, baseDir: null, version: null };
      }
      return {
        installed: true,
        baseDir,
        version:
          executable === null ? null : await versionOf(system, executable, CODEX_NPM_PACKAGES),
      };
    },
  };
}
