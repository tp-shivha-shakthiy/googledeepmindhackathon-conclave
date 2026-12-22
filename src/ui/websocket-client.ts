import type { UIMessage, ContextView, AgentId } from './types';
import { MockFeed, type FeedListener } from './mock-feed';

export type ConnectionMode = 'auto' | 'live' | 'mock';

const AGENT_IDS: readonly AgentId[] = ['cto', 'product', 'finance', 'research'];
/** How long a stakeholder card shows "speaking" after its intervention. */
const SPEAKING_DISPLAY_MS = 6000;

function toAgentId(raw: unknown): AgentId | null {
  const id = String(raw ?? '').toLowerCase();
  return (AGENT_IDS as readonly string[]).includes(id) ? (id as AgentId) : null;
}

export interface WebSocketClientOptions {
  url: string;
  mode?: ConnectionMode;
  onMessage: FeedListener;
  /** Called with raw PCM audio chunks from the model. */
  onAudio?: (buffer: ArrayBuffer) => void;
  /** Called when the model is interrupted by user speech — browser should stop audio. */
  onInterrupt?: () => void;
  /** Optional status callback: 'live' | 'mock' | 'connecting'. */
  onStatus?: (status: 'live' | 'mock' | 'connecting') => void;
}

/**
 * Receives backend events over WebSocket and normalizes them into UIMessages.
 * Falls back to the scripted MockFeed when the socket is unavailable or when
 * mode is 'mock', so the UI is always demoable. In 'auto' (default) it tries the
 * live socket and switches to the mock feed if the connection fails.
 */
export class WebSocketClient {
  private readonly url: string;
  private readonly mode: ConnectionMode;
  private readonly onMessage: FeedListener;
  private readonly onAudio?: (buffer: ArrayBuffer) => void;
  private readonly onInterrupt?: () => void;
  private readonly onStatus?: WebSocketClientOptions['onStatus'];
  private socket: WebSocket | null = null;
  private mockFeed: MockFeed | null = null;
  /** Stable color index per backend speaker id, in order of first appearance. */
  private readonly speakerIndex = new Map<string, number>();
  private interventionSeq = 0;
  private readonly idleTimers = new Map<AgentId, ReturnType<typeof setTimeout>>();

  constructor(options: WebSocketClientOptions) {
    this.url = options.url;
    this.mode = options.mode ?? 'auto';
    this.onMessage = options.onMessage;
    this.onAudio = options.onAudio;
    this.onInterrupt = options.onInterrupt;
    this.onStatus = options.onStatus;
  }

  connect(): void {
    if (this.mode === 'mock') {
      this.startMock();
      return;
    }
    this.onStatus?.('connecting');
    try {
      this.socket = new WebSocket(this.url);
    } catch {
      this.fallbackToMock();
      return;
    }

    this.socket.addEventListener('open', () => this.onStatus?.('live'));
    this.socket.addEventListener('message', (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        this.handleBinary(ev.data);
      } else {
        this.handleRaw(ev.data as string);
      }
    });
    // Ensure binary frames arrive as ArrayBuffer, not Blob.
    this.socket.binaryType = 'arraybuffer';
    this.socket.addEventListener('error', () => this.handleSocketDown());
    this.socket.addEventListener('close', () => this.handleSocketDown());
  }

  disconnect(): void {
    this.socket?.close();
    this.socket = null;
    this.mockFeed?.stop();
    this.mockFeed = null;
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
  }

  sendAudio(buffer: ArrayBuffer): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(buffer);
    }
  }

  private handleSocketDown(): void {
    if (this.mode === 'live') return; // caller insists on live; don't mask it
    if (!this.mockFeed) this.fallbackToMock();
  }

  private handleBinary(buffer: ArrayBuffer): void {
    const view = new Uint8Array(buffer);
    const tag = view[0];
    if (tag === 0x01) {
      // PCM audio response from the model — strip the type tag and forward.
      const pcm = buffer.slice(1);
      this.onAudio?.(pcm);
    }
  }

  private fallbackToMock(): void {
     
    console.warn('[ws] live socket unavailable — using mock feed');
    this.startMock();
  }

  private startMock(): void {
    this.onStatus?.('mock');
    this.mockFeed = new MockFeed({ loop: true });
    this.mockFeed.start(this.onMessage);
  }

  /** A granted intervention: list it, and show its agent as speaking for a while. */
  private interventionMessages(rawAgent: unknown, content?: string, urgency?: number): UIMessage[] {
    const agent = toAgentId(rawAgent);
    if (!agent) return [];
    const now = Date.now();
    this.interventionSeq += 1;

    const previous = this.idleTimers.get(agent);
    if (previous) clearTimeout(previous);
    this.idleTimers.set(agent, setTimeout(() => {
      this.idleTimers.delete(agent);
      this.onMessage({ kind: 'stakeholder', stakeholder: { id: agent, status: 'idle', lastInterventionAt: now } });
    }, SPEAKING_DISPLAY_MS));

    return [
      {
        kind: 'intervention',
        intervention: {
          id: `live-${this.interventionSeq}`,
          agent,
          urgency: typeof urgency === 'number' ? urgency : 0,
          state: 'granted',
          note: content,
        },
      },
      { kind: 'stakeholder', stakeholder: { id: agent, status: 'speaking', lastInterventionAt: now } },
    ];
  }

  private handleRaw(data: unknown): void {
    if (typeof data !== 'string') return;
    let event: { type?: string; payload?: unknown };
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    for (const msg of this.translate(event)) this.onMessage(msg);
  }

  /**
   * Maps a backend typed event to zero or more UIMessages. Mapped today:
   *   DELTA_PRODUCED -> context
   *   TRANSCRIPT_UPDATE -> transcript
   *   INTERRUPT_GRANTED (kernel) / INTERVENTION_VOICED (agent pool)
   *     -> intervention + stakeholder speaking (idle again after a few seconds)
   * Still unmapped because their payloads are empty: BLACKBOARD_UPDATED and
   * CYCLE_COMPLETED (blackboard and budget panels).
   */
  private translate(event: { type?: string; payload?: unknown }): UIMessage[] {
    switch (event.type) {
      case 'agent_interrupted':
        // Model was interrupted mid-sentence — stop audio playback immediately.
        this.onInterrupt?.();
        return [];
      case 'delta.produced': {
        const delta = (event.payload as { delta?: DeltaShape })?.delta;
        if (!delta) return [];
        const context: ContextView = {
          topic: delta.topics?.[0]?.label ?? 'Discussion',
          assumptions: (delta.assumptions ?? []).map((a) => a.statement),
          decisions: (delta.decisions ?? []).map((d) => d.description),
          risks: (delta.risks ?? []).map((r) => r.description),
        };
        return [{ kind: 'context', context }];
      }
      case 'transcript.update': {
        const seg = (event.payload as { segment?: SegmentShape })?.segment;
        if (!seg || !seg.text) return [];
        let index = this.speakerIndex.get(seg.speakerId);
        if (index === undefined) {
          index = this.speakerIndex.size;
          this.speakerIndex.set(seg.speakerId, index);
        }
        return [{
          kind: 'transcript',
          line: { id: seg.id, speaker: seg.speakerLabel, speakerIndex: index, text: seg.text },
        }];
      }
      case 'interrupt.granted': {
        const p = (event.payload as { proposal?: { agentId?: string; content?: string; urgency?: number } })?.proposal;
        return this.interventionMessages(p?.agentId, p?.content, p?.urgency);
      }
      case 'intervention.voiced': {
        const p = event.payload as { agentId?: string; content?: string; urgency?: number } | undefined;
        return this.interventionMessages(p?.agentId, p?.content, p?.urgency);
      }
      default:
        return [];
    }
  }
}

/** Minimal structural view of the backend TRANSCRIPT_UPDATE segment. */
interface SegmentShape {
  id: string;
  speakerId: string;
  speakerLabel: string;
  text: string;
}

/** Minimal structural view of the backend SemanticDelta used for translation. */
interface DeltaShape {
  topics?: { label: string }[];
  assumptions?: { statement: string }[];
  decisions?: { description: string }[];
  risks?: { description: string }[];
}
