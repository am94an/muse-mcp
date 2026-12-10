// Some MCP hosts pass a server only the env block from its config instead of merging it into the
// host's environment. Chromium will not start on Windows without SYSTEMROOT, and Playwright needs a
// home directory and a PATH. Fill in what is missing, never overwrite what is there.
import os from 'node:os';
import path from 'node:path';

export function repairEnv(
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
  homedir = os.homedir(),
  tmpdir = os.tmpdir()
) {
  const restored = [];
  const need = (key, value) => {
    if (!value) return;
    if (env[key] !== undefined && env[key] !== '') return;
    env[key] = value;
    restored.push(key);
  };

  if (platform === 'win32') {
    const winDir = env.SystemRoot || env.SYSTEMROOT || env.WINDIR || 'C:\\Windows';
    need('SYSTEMROOT', winDir);
    need('WINDIR', winDir);
    const profile = env.USERPROFILE || (env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : homedir);
    need('USERPROFILE', profile);
    if (profile && profile.length > 2) {
      need('HOMEDRIVE', profile.slice(0, 2));
      need('HOMEPATH', profile.slice(2));
    }
    need('APPDATA', path.win32.join(profile, 'AppData', 'Roaming'));
    need('LOCALAPPDATA', path.win32.join(profile, 'AppData', 'Local'));
    need('TEMP', tmpdir);
    need('TMP', tmpdir);
    const parts = [];
    if (env.PATH) parts.push(env.PATH);
    for (const p of [
      path.win32.dirname(execPath),
      path.win32.join(winDir, 'System32'),
      winDir,
      path.win32.join(winDir, 'System32', 'Wbem'),
      path.win32.join(winDir, 'System32', 'WindowsPowerShell', 'v1.0'),
    ]) {
      if (p) parts.push(p);
    }
    need('PATH', parts.join(';'));
    need('PATHEXT', '.COM;.EXE;.BAT;.CMD');
    need('COMSPEC', path.win32.join(winDir, 'System32', 'cmd.exe'));
  } else {
    need('HOME', homedir);
    need('TMPDIR', tmpdir);
    need('PATH', [path.dirname(execPath), '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':'));
  }
  return restored;
}
