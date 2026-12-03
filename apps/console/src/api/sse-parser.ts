interface Frame {
  event: string;
  id: string;
  data: string;
}

const MAX_FRAME_CHARS = 64 * 1024;

/** Parse decoded SSE text a line at a time, dispatching only blank-line-terminated events. */
export function createSseParser(
  onFrame: (frame: Frame) => void,
  onHeartbeat?: () => void,
): {
  push: (chunk: string) => void;
} {
  let partial = '';
  let skipLf = false;
  let id = '';
  let event = '';
  let data = '';

  function readLine(line: string): void {
    if (line === ': ping') {
      onHeartbeat?.();
      return;
    }
    if (line === '') {
      if (data !== '') onFrame({ event: event || 'message', id, data: data.slice(0, -1) });
      event = '';
      data = '';
      return;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'event':
        event = value;
        break;
      case 'data':
        data += value + '\n';
        if (data.length > MAX_FRAME_CHARS) throw new Error('SSE event is too large');
        break;
      case 'id':
        if (!value.includes(String.fromCharCode(0))) id = value;
        break;
      default:
        break;
    }
  }

  return {
    push(chunk) {
      // A CR terminates its line immediately. Skip a following LF even across chunks.
      const lines = /[\r\n]/g;
      let from = 0;
      for (const match of chunk.matchAll(lines)) {
        const index = match.index;
        if (!(skipLf && match[0] === '\n' && index === from)) {
          const line = partial + chunk.slice(from, index);
          if (line.length > MAX_FRAME_CHARS) throw new Error('SSE line is too large');
          readLine(line);
          partial = '';
        }
        skipLf = match[0] === '\r';
        from = index + 1;
      }
      if (from < chunk.length) {
        skipLf = false;
        partial += chunk.slice(from);
        if (partial.length > MAX_FRAME_CHARS) throw new Error('SSE line is too large');
      }
    },
  };
}
