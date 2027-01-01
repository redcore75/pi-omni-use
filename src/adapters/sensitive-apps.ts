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
  // Linux 파일 관리자의 WM_CLASS
  ...['thunar', 'nautilus', 'org.gnome.nautilus', 'nemo', 'caja', 'dolphin', 'org.kde.dolphin'],
  ...['pcmanfm', 'pcmanfm-qt', 'io.elementary.files'],
]

/** 입력마다 승인받을 앱. 목록은 완전하지 않으므로 앱 허용 목록이 기본 경계다 */
export function isSensitiveApp(identifier: string): boolean {
  const name = identifier.split(/[\\/]/).at(-1)?.toLowerCase() ?? ''
  return SENSITIVE.includes(name)
}
