import { win32 } from 'node:path'

const browserOpen = 'Use browser.use with action "open" for public websites, local previews, and visible browser windows.'
const managedLaunch = `${browserOpen} Use background.start for a server or watcher, passing its command and arguments.`
const foregroundServer = 'Run this server with background.start and check its logs with background.output.'

function executable(command: string): string {
  return win32.basename(command.trim().replace(/^"|"$/g, '')).toLowerCase().replace(/\.exe$/, '')
}

/** Recognize the usual Windows wrappers that create unmanaged desktop processes. */
export function windowsLaunchIssue(
  command: string, args: readonly string[], method: 'process.run' | 'background.start',
): string | undefined {
  const program = executable(command)
  if (['wt', 'windowsterminal', 'conhost', 'openconsole'].includes(program)) return managedLaunch
  if (['chrome', 'msedge', 'firefox', 'chromium', 'brave', 'opera'].includes(program) &&
      args.some((arg) => /^https?:\/\//i.test(arg)) && !args.some((arg) => /^--?headless(?:=|$)/i.test(arg))) {
    return browserOpen
  }

  if (program === 'cmd') {
    const index = args.findIndex((arg) => /^\/[ck]$/i.test(arg))
    if (index !== -1) {
      if (args[index]?.toLowerCase() === '/k') return managedLaunch
      const script = args.slice(index + 1).join(' ').trim()
      const statements = script.match(/(?:\^.|"[^"]*"|[^"&|\r\n^]+)+/g) ?? []
      if (statements.some((statement) => /^\s*@?\s*"?(?:call\s+)?start(?=\s|"|$)/i.test(statement))) {
        return managedLaunch
      }
      if (method === 'process.run' && statements.some((statement) =>
        /^\s*@?\s*"?(?:py|python(?:3(?:\.\d+)?)?)(?:\.exe)?\s+-m\s+http\.server(?=\s|"|$)/i.test(statement) &&
        !/\s(?:-h|--help)(?=\s|"|$)/.test(statement))) return foregroundServer
    }
  }

  if (program === 'powershell' || program === 'pwsh') {
    const index = args.findIndex((arg) => /^-(?:c|command|f|file|e|enc|encodedcommand)$/i.test(arg))
    const options = index === -1 ? args : args.slice(0, index)
    if (options.some((arg) => /^-noexit$/i.test(arg))) return managedLaunch
    const scriptStart = index === -1 ? args.findIndex((arg) => !arg.startsWith('-'))
      : /^-(?:c|command)$/i.test(args[index] ?? '') ? index + 1 : -1
    if (scriptStart !== -1) {
      const script = args.slice(scriptStart).join(' ')
      const statements = script.match(/(?:`.|"(?:`.|[^"])*"|'(?:''|[^'])*'|[^"'`;|&\r\n]+)+/g) ?? []
      if (statements.some((statement) => /^\s*["']?(?:Start-Process|start|saps)(?=\s|['"]|$)/i.test(statement))) {
        return managedLaunch
      }
    }
  }

  if (method === 'process.run' && /^(?:py|python(?:3(?:\.\d+)?)?)$/.test(program)) {
    const index = args.indexOf('-m')
    if (index !== -1 && args[index + 1] === 'http.server' && !args.slice(index + 2).some((arg) => /^-h$|^--help$/.test(arg))) {
      return foregroundServer
    }
  }
  return undefined
}
