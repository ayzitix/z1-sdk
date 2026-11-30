// Dependency-free ESM module used by the node-host image tests. Like every
// module in this directory it only touches `node:` builtins and the ctx proxies.
export const nodes = [
  {
    id: 'com.example.images.put',
    version: '1.0.0',
    title: 'Put artifact file',
    category: 'example',
    inputs: [],
    outputs: [],
    async execute(ctx) {
      // Pass-through on purpose: the test decides which arguments reach the
      // broker, and the answer or the refusal is the whole observation.
      const request = {}
      for (const key of ['path', 'data', 'name', 'mime', 'maxBytes']) {
        if (ctx.inputs[key] !== undefined) request[key] = ctx.inputs[key]
      }
      const result = await ctx.artifacts.putFile(request)
      return { result }
    },
  },
]
