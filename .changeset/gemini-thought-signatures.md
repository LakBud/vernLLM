---
'vern-llm': minor
---

`fromGemini` now sends a function call's `thoughtSignature` back when the call is replayed in `history`. Before, it was dropped, so Gemini models that enforce signatures rejected the next tool loop request with a 400.

The signature is kept on the new optional `ToolCall.providerMetadata`, for `call()`, `stream: true` chunks, `finalResult` and cached replays:

```ts
const first = await llm.call({ userContent: 'Weather in New York?', tools: [weatherTool] });

if (first.type === 'tool_calls') {
  first.toolCalls[0].providerMetadata; // { gemini: { thoughtSignature: '...' } }

  await llm.call({
    userContent: 'Weather in New York?',
    tools: [weatherTool],
    history: [
      { role: 'assistant', toolCalls: first.toolCalls },
      { role: 'tool', toolResults },
    ],
  });
}
```

Existing code keeps compiling, and passing `toolCalls` back as returned needs no change. Code that rebuilds calls from `id`, `name` and `arguments` must also copy `providerMetadata`. Each target receives only its own namespace, so an OpenAI compatible fallback never sees it, and request snapshots in `attempts` leave it out. Gemini function responses are now sent in the order of the calls they answer.
