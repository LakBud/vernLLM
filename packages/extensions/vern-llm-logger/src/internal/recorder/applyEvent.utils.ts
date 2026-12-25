import type { CallRecorder } from './callRecorder.js';
import type { VernLLMEvent } from 'vern-llm';

/**
 * Maps one event to a change on the recorder. `false` for a breaker change the recorder can no
 * longer take, which the caller writes on its own.
 */
export function applyEvent(
  recorder: CallRecorder,
  event: VernLLMEvent,
  keepCustomEvent: (name: string) => boolean,
): boolean {
  switch (event.kind) {
    case 'rate_limited':
      recorder.queued(event.waitedMs);
      break;
    case 'retry':
      recorder.retried(event.delayMs, event.error, event.chain);
      break;
    case 'fallback':
      recorder.fellBack(event.elapsedMs, event.error, event.chain);
      break;
    case 'circuit_state':
      return recorder.noteBreaker({
        provider: event.provider,
        model: event.model,
        from: event.from,
        to: event.to,
      });
    case 'middleware': {
      const note = { kind: event.hook, name: event.middleware } as const;
      recorder.noteMiddleware(
        event.patchedFields ? { ...note, patchedFields: [...event.patchedFields] } : note,
      );
      break;
    }
    case 'usage':
      recorder.setUsage(event.usage, false, event.chain);
      break;
    case 'usage_failure':
      recorder.setUsage(event.usage, true, event.chain);
      break;
    case 'custom':
      if (keepCustomEvent(event.name)) recorder.addCustom(event.name, event.data);
  }
  return true;
}
