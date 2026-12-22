import { describe, it, expect, vi, afterEach } from 'vitest';
import { WebSocketClient } from '../../../src/ui/websocket-client';
import type { UIMessage } from '../../../src/ui/types';

/** Feeds a backend frame through the client's translation layer. */
function feed(client: WebSocketClient, event: unknown): void {
  (client as unknown as { handleRaw(data: string): void }).handleRaw(JSON.stringify(event));
}

function makeClient() {
  const messages: UIMessage[] = [];
  const client = new WebSocketClient({ url: 'ws://unused', onMessage: (m) => messages.push(m) });
  return { client, messages };
}

afterEach(() => vi.useRealTimers());

describe('WebSocketClient translation', () => {
  it('maps transcript.update to a transcript line with a stable speaker index', () => {
    const { client, messages } = makeClient();
    const seg = (id: string, speakerId: string, text: string) => ({
      type: 'transcript.update',
      payload: { segment: { id, speakerId, speakerLabel: `Label ${speakerId}`, text, startMs: 0 } },
    });
    feed(client, seg('1', 'a', 'first'));
    feed(client, seg('2', 'b', 'second'));
    feed(client, seg('3', 'a', 'third'));

    const lines = messages.flatMap((m) => (m.kind === 'transcript' ? [m.line] : []));
    expect(lines.map((l) => [l.text, l.speaker, l.speakerIndex])).toEqual([
      ['first', 'Label a', 0],
      ['second', 'Label b', 1],
      ['third', 'Label a', 0],
    ]);
  });

  it('maps a kernel grant to an intervention and a speaking card that returns to idle', () => {
    vi.useFakeTimers();
    const { client, messages } = makeClient();
    feed(client, {
      type: 'interrupt.granted',
      payload: { tickId: 't', contextVersion: 1, timestamp: 0, proposal: { agentId: 'cto', urgency: 0.8, content: 'Two weeks is unrealistic.' } },
    });

    expect(messages[0]).toMatchObject({
      kind: 'intervention',
      intervention: { agent: 'cto', urgency: 0.8, state: 'granted', note: 'Two weeks is unrealistic.' },
    });
    expect(messages[1]).toMatchObject({ kind: 'stakeholder', stakeholder: { id: 'cto', status: 'speaking' } });

    vi.advanceTimersByTime(6000);
    expect(messages[2]).toMatchObject({ kind: 'stakeholder', stakeholder: { id: 'cto', status: 'idle' } });
  });

  it('maps an agent-pool intervention.voiced and ignores unknown agents', () => {
    const { client, messages } = makeClient();
    feed(client, { type: 'intervention.voiced', payload: { agentId: 'Finance', urgency: 0.6, content: 'No cost estimate.' } });
    feed(client, { type: 'intervention.voiced', payload: { agentId: 'legal', urgency: 0.9, content: 'x' } });

    const interventions = messages.flatMap((m) => (m.kind === 'intervention' ? [m.intervention] : []));
    expect(interventions).toHaveLength(1);
    expect(interventions[0]).toMatchObject({ agent: 'finance', note: 'No cost estimate.' });
    client.disconnect();
  });
});
