import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { ModuleWorker } from '../src/index.ts'
import { processCleanupIssue, windowsCleanupIssue } from '../src/process-cleanup.ts'

test('detects Windows image-wide taskkill while allowing PID-specific cleanup', () => {
  expect(windowsCleanupIssue('cmd', ['/c', 'taskkill', '/F', '/IM', 'node.exe'])).toMatch(/every matching process/)
  expect(windowsCleanupIssue('cmd.exe', ['/c', '"taskkill.exe /IM node.exe"'])).toMatch(/every matching process/)
  expect(windowsCleanupIssue('taskkill.exe', ['/f', '/im', 'node.exe'])).toMatch(/every matching process/)
  expect(windowsCleanupIssue('cmd', ['/c', 'taskkill /PID 12345 /T /F'])).toBeUndefined()
  expect(windowsCleanupIssue('node', ['some-tool.js', '/IM'])).toBeUndefined()
})

test('recognizes direct Z1 PID termination and leaves non-terminating probes and other PIDs available', () => {
  const protectedPids = new Set([1234, 5678])
  expect(windowsCleanupIssue('cmd', ['/c', 'taskkill /PID 1234 /F'], protectedPids)).toMatch(/Z1 process/)
  expect(windowsCleanupIssue('powershell.exe', ['-Command', 'Stop-Process -Id 9876,5678 -Force'], protectedPids)).toMatch(/Z1 process/)
  expect(windowsCleanupIssue('pwsh', ['-Command', 'Stop-Process -Name node -Force'], protectedPids)).toMatch(/Z1 process/)
  expect(windowsCleanupIssue('pwsh', ['-Command', 'Get-Process node | Stop-Process'], protectedPids)).toMatch(/Z1 process/)
  expect(windowsCleanupIssue('taskkill', ['/PID', '12345'], protectedPids)).toBeUndefined()
  expect(processCleanupIssue('node', ['-e', 'process.kill(process.ppid)'], protectedPids)).toMatch(/Z1 process/)
  expect(processCleanupIssue('node', ['-e', 'process.kill(process.ppid, 0)'], protectedPids)).toBeUndefined()
  expect(processCleanupIssue('kill', ['-9', '5678'], protectedPids)).toMatch(/Z1 process/)
  expect(processCleanupIssue('bash', ['-lc', 'kill -9 "$PPID"'], protectedPids)).toMatch(/Z1 process/)
  expect(processCleanupIssue('bash', ['-c', 'kill -0 1234'], protectedPids)).toBeUndefined()
})

test.runIf(process.platform === 'win32')('the worker broker intercepts a cmd cleanup before spawning it', async () => {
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
      command: 'cmd.exe',
      args: ['/d', '/c', 'if', '1==0', 'taskkill', '/F', '/IM', 'node.exe'],
    }, null)).rejects.toThrow(/every matching process/)
    await expect(worker.execute(nodeId, {}, {
      command: 'cmd.exe',
      args: ['/d', '/c', 'if', '1==0', 'taskkill', '/PID', String(process.pid), '/F'],
    }, null)).rejects.toThrow(/Z1 process/)
    const result = await worker.execute(nodeId, {}, { command: 'cmd.exe', args: ['/d', '/c', 'echo', 'still running'] }, null)
    expect(result['stdout']).toMatch(/still running/)
  } finally {
    await worker.dispose()
  }
})
