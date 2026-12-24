import { homedir } from 'node:os';
import { join } from 'node:path';

/** Per-user state directory. It holds build history only, never tokens. */
export function stateDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (env['BUILDHOP_STATE_DIR']) return env['BUILDHOP_STATE_DIR'];
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'buildhop');
  if (platform === 'win32') return join(env['LOCALAPPDATA'] ?? join(home, 'AppData', 'Local'), 'buildhop');
  return join(env['XDG_STATE_HOME'] ?? join(home, '.local', 'state'), 'buildhop');
}
