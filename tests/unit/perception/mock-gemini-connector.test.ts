import { describe, it, expect } from 'vitest';
import { MockGeminiConnector } from '../../../src/perception/mock-gemini-connector';
import type { RawTranscript } from '../../../src/perception/types';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('MockGeminiConnector', () => {
  // Regression: the WS server registers a transcript handler after the
  // perception engine. A single-slot handler let the second replace the first,
  // so the engine never saw transcripts.
  it('delivers each line to every registered transcript handler', async () => {
    const connector = new MockGeminiConnector({
      script: [{ speakerTag: 'A', text: 'We should migrate.', delayMs: 1 }],
    });
    const first: RawTranscript[] = [];
    const second: RawTranscript[] = [];
    connector.onTranscript((raw) => first.push(raw));
    connector.onTranscript((raw) => second.push(raw));

    await connector.connect();
    await wait(30);
    await connector.disconnect();

    expect(first.map((r) => r.text)).toEqual(['We should migrate.']);
    expect(second.map((r) => r.text)).toEqual(['We should migrate.']);
  });
});
