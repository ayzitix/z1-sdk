import { win32 } from 'node:path'

const broadKillMessage =
  'taskkill /IM terminates every matching process. Stop work started by Z1 with background.stop, or use a verified PID.'
const protectedKillMessage =
  'This command targets a Z1 process. To restart Z1, use reboot and get the user’s confirmation.'

function executableName(command: string): string {
  return win32.basename(command.trim().replace(/^"|"$/g, '')).toLowerCase().replace(/\.exe$/, '')
}

/** Catch accidental mass cleanup and literal PID targets without executing the command. */
export function windowsCleanupIssue(
  command: string, args: readonly string[], protectedPids: ReadonlySet<number> = new Set(),
): string | undefined {
  const name = executableName(command)
  const text = args.join(' ')
  const shells = ['cmd', 'powershell', 'pwsh']
  const taskkillArgs = name === 'taskkill'
    ? [text]
    : shells.includes(name)
      ? [...text.matchAll(/(?:^|[\s"'\\/;&|()])taskkill(?:\.exe)?(?=[\s"']|$)([^;&|\r\n]*)/gi)]
          .map((match) => match[1] ?? '')
      : []
  for (const parameters of taskkillArgs) {
    if (/(?:^|\s)["']?\/im(?=\s|:|["']|$)/i.test(parameters)) return broadKillMessage
    for (const match of parameters.matchAll(/(?:^|\s)["']?\/pid[\s:"']+(\d+)/gi)) {
      if (protectedPids.has(Number(match[1]))) return protectedKillMessage
    }
  }
  if (shells.includes(name)) {
    if (/\bGet-Process\s+(?:-Name\s+)?["']?(?:node(?:\.exe)?|node\*|\*)(?=\s|[,"'|]|$)[^;&|\r\n]*\|\s*(?:Stop-Process|spps)\b/i.test(text)) {
      return protectedKillMessage
    }
    for (const match of text.matchAll(/\b(?:Stop-Process|spps)\s+([^;&|\r\n]+)/gi)) {
      const parameters = match[1] ?? ''
      const ids = /(?:^|\s)-(?:id|pid)[\s:]+([\d,\s]+)/i.exec(parameters)?.[1] ??
        /^(\d+(?:\s*,\s*\d+)*)\b/.exec(parameters)?.[1]
      if (ids?.match(/\d+/g)?.some((id) => protectedPids.has(Number(id)))) return protectedKillMessage
      if (/(?:^|\s)-name[\s:]+["']?(?:node(?:\.exe)?|node\*|\*)(?=\s|,|["']|$)/i.test(parameters)) {
        return protectedKillMessage
      }
    }
  }
  return undefined
}

function posixCleanupIssue(name: string, args: readonly string[], protectedPids: ReadonlySet<number>): boolean {
  if (name === 'kill') {
    return !args.includes('-0') && args.some((arg) =>
      (/^\d+$/.test(arg) && protectedPids.has(Number(arg))) || arg === '$PPID' || arg === '${PPID}',
    )
  }
  return ['killall', 'pkill'].includes(name) &&
    args.some((arg) => /^(?:node(?:\.exe)?|node\*|\.\*)$/i.test(arg))
}

export function processCleanupIssue(command: string, args: readonly string[], protectedPids: ReadonlySet<number>): string | undefined {
  if (process.platform === 'win32') {
    const issue = windowsCleanupIssue(command, args, protectedPids)
    if (issue !== undefined) return issue
  }
  const name = executableName(command)
  const text = args.join(' ')
  if (name === 'node' && args.some((arg) => ['-e', '--eval', '-p', '--print'].includes(arg))) {
    for (const match of text.matchAll(/\bprocess\.kill\s*\(\s*(process\.ppid|\d+)\s*(?=,|\))/g)) {
      const tail = text.slice((match.index ?? 0) + match[0].length)
      if (/^,\s*0\s*\)/.test(tail)) continue
      if (match[1] === 'process.ppid' || protectedPids.has(Number(match[1]))) return protectedKillMessage
    }
  }
  if (posixCleanupIssue(name, args, protectedPids)) return protectedKillMessage
  if (['sh', 'bash', 'dash', 'zsh', 'ksh'].includes(name)) {
    const commandIndex = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg))
    const script = commandIndex === -1 ? '' : args[commandIndex + 1] ?? ''
    for (const statement of script.split(/[;&|\r\n]/)) {
      const [program = '', ...parameters] = statement.trim().replace(/["']/g, '').split(/\s+/)
      if (posixCleanupIssue(executableName(program), parameters, protectedPids)) return protectedKillMessage
    }
  }
  return undefined
}
