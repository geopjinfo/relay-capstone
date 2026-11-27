import type {
  OutboundRequest,
  OutboundResponse,
  SideEffectClient,
} from '../../src/ports/side-effect-client.js';

/** Records every request and answers from a queue; an Error in the queue is thrown instead. */
export class FakeSideEffectClient implements SideEffectClient {
  readonly requests: OutboundRequest[] = [];
  private readonly answers: (OutboundResponse | Error)[] = [];

  answer(...answers: (OutboundResponse | Error)[]): this {
    this.answers.push(...answers);
    return this;
  }

  send(request: OutboundRequest): Promise<OutboundResponse> {
    this.requests.push(request);
    const next = this.answers.shift() ?? { status: 200, body: {}, replayed: false };
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }
}
