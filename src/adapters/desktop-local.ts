import { readFile } from 'node:fs/promises'

/** PNG 머리말에서 크기를 읽는다 */
export async function pngSize(path: string): Promise<{ widthPx: number; heightPx: number }> {
  const bytes = await readFile(path)
  const isPng =
    bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.toString('latin1', 12, 16) === 'IHDR'
  if (!isPng) throw new Error('PNG가 아닙니다')
  return { widthPx: bytes.readUInt32BE(16), heightPx: bytes.readUInt32BE(20) }
}

const SENSITIVE = [
  ...[
    'cmd.exe',
    'powershell.exe',
    'pwsh.exe',
    'windowsterminal.exe',
    'wt.exe',
    'regedit.exe',
    'mmc.exe',
    'explorer.exe',
  ],
  ...['powershell_ise.exe', 'systemsettings.exe', 'taskmgr.exe', 'wsl.exe', 'bash.exe'],
  ...['com.apple.terminal', 'com.googlecode.iterm2', 'com.apple.scripteditor2', 'com.apple.systempreferences'],
  ...[
    'com.apple.finder',
    'gnome-terminal',
    'gnome-terminal-server',
    'konsole',
    'xterm',
    'kitty',
    'alacritty',
    'gnome-control-center',
  ],
]

/** 입력마다 승인받을 앱. 목록은 완전하지 않으므로 앱 허용 목록이 기본 경계다 */
export function isSensitiveApp(identifier: string): boolean {
  const name = identifier.split(/[\\/]/).at(-1)?.toLowerCase() ?? ''
  return SENSITIVE.includes(name)
}
