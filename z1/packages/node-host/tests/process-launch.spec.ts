import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { ModuleWorker } from '../src/index.ts'
import { windowsLaunchIssue } from '../src/process-launch.ts'

test('routes Windows desktop launches to the browser or background tool', () => {
  for (const method of ['process.run', 'background.start'] as const) {
    expect(windowsLaunchIssue('cmd.exe', ['/d', '/c', 'start /B python -m http.server 8756'], method)).toMatch(/background.start/)
    expect(windowsLaunchIssue('cmd.exe', ['/d', '/c', 'echo ready && start chrome http://127.0.0.1:8756/'], method)).toMatch(/browser\.use/)
    expect(windowsLaunchIssue('powershell.exe', ['-Command', 'Write-Output ready; Start-Process python'], method)).toMatch(/background.start/)
    expect(windowsLaunchIssue('powershell.exe', ['-NoProfile', 'Start-Process python'], method)).toMatch(/background.start/)
    expect(windowsLaunchIssue('cmd.exe', ['/k', 'npm', 'run', 'dev'], method)).toMatch(/background.start/)
    expect(windowsLaunchIssue('pwsh', ['-NoExit', '-File', 'server.ps1'], method)).toMatch(/background.start/)
    expect(windowsLaunchIssue('wt', ['cmd', '/c', 'echo hello'], method)).toMatch(/background.start/)
    expect(windowsLaunchIssue('chrome.exe', ['--new-window', 'http://localhost:8756/'], method)).toMatch(/browser\.use/)
    expect(windowsLaunchIssue('chrome.exe', ['--headless=new', 'http://localhost:8756/'], method)).toBeUndefined()
    expect(windowsLaunchIssue('cmd.exe', ['/d', '/c', 'echo "fish & start this"'], method)).toBeUndefined()
    expect(windowsLaunchIssue('pwsh', ['-c', 'Write-Output "one; Start-Process two"'], method)).toBeUndefined()
  }
})

test('runs Python’s preview server only as a managed task', () => {
  const args = ['-m', 'http.server', '8756', '--bind', '127.0.0.1']
  expect(windowsLaunchIssue('python.exe', args, 'process.run')).toMatch(/background.start/)
  expect(windowsLaunchIssue('python.exe', args, 'background.start')).toBeUndefined()
  expect(windowsLaunchIssue('cmd.exe', ['/c', 'python', ...args], 'process.run')).toMatch(/background.start/)
  expect(windowsLaunchIssue('cmd.exe', ['/c', 'npm', 'run', 'dev'], 'background.start')).toBeUndefined()
  expect(windowsLaunchIssue('py', ['-m', 'http.server', '--help'], 'process.run')).toBeUndefined()
  expect(windowsLaunchIssue('python', ['-c', 'print("hello")'], 'process.run')).toBeUndefined()
})

test.runIf(process.platform === 'win32')('the SDK broker rejects a shell wrapper before launching it', async () => {
  const nodeId = 'com.example.caps.run'
  const worker = new ModuleWorker({
    moduleDir: fileURLToPath(new URL('./fixtures/capabilities', import.meta.url)),
    entry: 'index.js',
    manifestNodeIds: [nodeId, 'com.example.caps.list', 'com.example.caps.stat'],
    capabilities: { process: { spawn: ['*'] } },
  })
  try {
    await worker.start()
    await expect(worker.execute(nodeId, {}, {
      command: 'cmd.exe', args: ['/d', '/c', 'exit 12 & start z1-test-unused.exe'],
    }, null)).rejects.toThrow(/background.start/)
    const result = await worker.execute(nodeId, {}, {
      command: 'cmd.exe', args: ['/d', '/c', 'echo', 'still running'],
    }, null)
    expect(result['stdout']).toMatch(/still running/)
  } finally {
    await worker.dispose()
  }
})
