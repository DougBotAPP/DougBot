/**
 * The `data` of each server-sent event in a response body, its `data:` lines joined, for an API spoken over plain
 * `fetch` (the SDKs read their own streams). Lines may end in LF, CR or CRLF, and an event may span chunks.
 */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  const data: string[] = [];
  let afterCr = false;
  try {
    for (let done = false; !done; ) {
      const chunk = await reader.read();
      done = chunk.done;
      let text = decoder.decode(chunk.value, { stream: !done });
      if (text) {
        // A CR already ended its line; a following LF is its second byte, even in another chunk.
        if (afterCr && text.startsWith("\n")) text = text.slice(1);
        afterCr = text.endsWith("\r");
        text = text.replace(/\r\n?/g, "\n");
      }
      // Flush a provider's final event even without the blank line. Scan only newly decoded text.
      if (done) text += "\n\n";
      let from = 0;
      for (let to = text.indexOf("\n"); to >= 0; to = text.indexOf("\n", from)) {
        const tail = text.slice(from, to);
        const line = parts.length ? parts.join("") + tail : tail;
        parts.length = 0;
        from = to + 1;
        if (line.startsWith("data:")) data.push(line.slice(line[5] === " " ? 6 : 5));
        if (!line && data.length) {
          const message = data.join("\n");
          data.length = 0;
          if (message) yield message;
        }
      }
      if (from < text.length) parts.push(text.slice(from));
    }
  } finally {
    // A reader that stops early (an error event, a reply it can't read) closes the connection.
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
