import { isJsonObject, settingsObject, strings } from '../../system/json.ts';
import type { CollectedFile } from '../adapter.ts';
import { bundlePathInside } from '../shared/file-gathering.ts';
import { pathsOf } from '../shared/detector-system.ts';
import { homeFilesIn, homeProgramReason } from '../shared/home-programs.ts';
import { CLAUDE_JSON_BUNDLE_PATH } from './global-paths.ts';
import { CLAUDE_JSON_PROJECT_BUNDLE_PATH } from './project-paths.ts';
import { commandWords, pathWords } from '../shared/command-words.ts';

/** The files that hold MCP servers, as they are saved. */
const MCP_FILES: ReadonlySet<string> = new Set([
  '.mcp.json',
  CLAUDE_JSON_BUNDLE_PATH,
  CLAUDE_JSON_PROJECT_BUNDLE_PATH,
]);

/**
 * Names each MCP server among `found` that runs a file of the user's own in the home folder (its
 * script, or its `headersHelper`), which no setup holds, unless the setup holds that file anyway.
 * `folder`: where the setup is, the base folder or the project.
 */
export async function nameMcpPrograms(
  found: readonly CollectedFile[],
  context: {
    readonly homedir: string;
    readonly platform: NodeJS.Platform;
    readonly folder: string;
  },
  onSkipped: ((what: string, reason: string) => void) | undefined,
): Promise<void> {
  if (onSkipped === undefined) return;
  const saved = new Set(found.map((file) => file.path));
  const path = pathsOf(context.platform);
  for (const file of found.filter((each) => MCP_FILES.has(each.path))) {
    const servers = settingsObject(file.content)?.['mcpServers'];
    for (const [name, server] of Object.entries(isJsonObject(servers) ? servers : {})) {
      if (!isJsonObject(server)) continue;
      const { command, args, headersHelper } = server;
      const words = [
        ...(typeof command === 'string' ? [command] : []),
        ...strings(args),
        ...(typeof headersHelper === 'string' ? commandWords(headersHelper) : []),
      ];
      for (const { native, shown } of await homeFilesIn(pathWords(words), context)) {
        // One in the project or a synced folder is there on the other PC too.
        const inside = bundlePathInside(path, context.folder, native);
        if (
          inside !== null &&
          (saved.has(inside) || !file.path.startsWith(CLAUDE_JSON_BUNDLE_PATH))
        )
          continue;
        onSkipped(`MCP server ${name}`, homeProgramReason(shown));
      }
    }
  }
}
