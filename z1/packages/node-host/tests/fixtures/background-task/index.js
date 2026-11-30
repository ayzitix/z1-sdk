// A node that starts a child the *host* owns but this worker asked for: the
// task belongs to the `BackgroundTasks` inside the worker's `ModuleWorker`, so
// a respawn that abandons that worker leaves a live process nobody can reach.
//
// `taskPid` is the task's own pid (a `setInterval` that never exits) and
// `workerPid` is this child's, so a test can kill the worker and watch what the
// runtime does with the task.
export const nodes = [
  {
    id: 'com.example.background-task.dev',
    version: '1.0.0',
    title: 'Dev',
    category: 'example',
    inputs: [],
    outputs: [
      { kind: 'data', id: 'task', schema: { type: 'string' } },
      { kind: 'data', id: 'taskPid', schema: { type: 'string' } },
      { kind: 'data', id: 'workerPid', schema: { type: 'string' } },
    ],
    async execute(ctx) {
      const task = await ctx.process.background.start({
        command: process.execPath,
        args: ['-e', 'setInterval(()=>{},1000)'],
      })
      return {
        task: task.id,
        taskPid: String(task.pid),
        workerPid: String(process.pid),
      }
    },
  },
]
