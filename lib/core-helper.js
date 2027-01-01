// One of the voice core's helpers. It waits for pieces of work in shared memory, and never returns.
onmessage = async ({ data: { module, memory, who, stack } }) => {
  const core = (await WebAssembly.instantiate(module, { env: { memory } })).exports;
  core.__stack_pointer.value = stack;
  postMessage('ready');
  core.helper(who);
};
