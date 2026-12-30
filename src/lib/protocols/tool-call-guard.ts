import { globalAsyncLocalStorage } from '../utils/global-async-local-storage';

/** The final arguments of one tool call, immediately before it is dispatched. */
export interface GuardedToolCall {
  agentUrl: string;
  toolName: string;
  /** Wire arguments, after builders, version envelope and downgrade translation. */
  args: Record<string, unknown>;
  /** AdCP release the arguments are written for. */
  adcpVersion?: string;
  serverVersion?: string;
  /** Sent with only a list credential the agent issued during the run, never the caller's own. */
  issuedListCredential?: boolean;
}

/**
 * Checks every tool call made inside {@link withToolCallGuard}.
 *
 * It runs after every request transformation, so it sees what the agent will
 * see. `before` throws to stop the call and may return amended arguments.
 */
export interface ToolCallGuard {
  before(call: GuardedToolCall): Record<string, unknown>;
  after(call: GuardedToolCall, response: unknown): void;
  failed(call: GuardedToolCall, error: unknown): void;
}

const storage = globalAsyncLocalStorage<ToolCallGuard>('toolCallGuard');

export function withToolCallGuard<T>(guard: ToolCallGuard, fn: () => Promise<T>): Promise<T> {
  return storage.run(guard, fn);
}

export function activeToolCallGuard(): ToolCallGuard | undefined {
  return storage.getStore();
}

/** Run one dispatch under the active guard. Without a guard this only calls `dispatch`. */
export async function dispatchGuardedToolCall<T>(
  call: GuardedToolCall,
  dispatch: (args: Record<string, unknown>) => Promise<T>
): Promise<T> {
  const guard = activeToolCallGuard();
  if (!guard) return dispatch(call.args);
  const args = guard.before(call);
  const sent = { ...call, args };
  let response: T;
  try {
    response = await dispatch(args);
  } catch (error) {
    guard.failed(sent, error);
    throw error;
  }
  guard.after(sent, response);
  return response;
}
