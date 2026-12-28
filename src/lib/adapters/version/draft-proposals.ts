/** The draft proposals of an answer that the peer's release cannot carry as their terms were hashed. */

import { mapData, type CoveredPart } from './digests';
import { jsonPath, jsonPointer, valueAt, type PayloadPath } from './payload-paths';
import { lineOf, listed, readableIn, type Readers, type WithheldNotice } from './readers';

/** A list of drafts, which of them are left out, and what a digest covers in each of its drafts. */
interface Gone {
  list: PayloadPath;
  indexes: Set<number>;
  parts: ReadonlyMap<number, CoveredPart[]>;
}

export class Drafts {
  private readonly gone = new Map<string, Gone>();
  private readonly parts = new Map<string, Map<number, CoveredPart[]>>();
  private readonly here: string;

  constructor(
    private readonly payload: unknown,
    private readonly toolName: string,
    lower: string,
    parts: readonly CoveredPart[],
    private readonly readers: Readers
  ) {
    this.here = lineOf(lower);
    for (const part of parts) {
      const draft = this.draftAround(part.path);
      if (!draft) continue;
      const list = jsonPointer(draft.list);
      const drafts = this.parts.get(list) ?? new Map<number, CoveredPart[]>();
      const held = drafts.get(draft.index) ?? [];
      held.push(part);
      this.parts.set(list, drafts.set(draft.index, held));
    }
  }

  /** Leave out the draft that holds the part at `path`. False when no draft does. */
  leaveOut(path: PayloadPath): boolean {
    const draft = this.draftAround(path);
    if (!draft) return false;
    const list = jsonPointer(draft.list);
    const entry = this.gone.get(list) ?? { list: draft.list, indexes: new Set(), parts: this.parts.get(list)! };
    entry.indexes.add(draft.index);
    this.gone.set(list, entry);
    return true;
  }

  private draftAround(path: PayloadPath): { list: PayloadPath; index: number } | undefined {
    const depth = this.toolName === 'request_proposals' ? 0 : 2;
    const index = path[depth + 1];
    if (depth === 2 && path[0] !== 'results') return undefined;
    if (path[depth] !== 'proposals' || typeof index !== 'number') return undefined;
    return { list: path.slice(0, depth + 1), index };
  }

  /** `edited`, a copy of the payload with the same lists, without them and in the form the peer has for the rest. */
  without(edited: unknown): unknown {
    if (this.gone.size === 0) return edited;
    const root = this.gone.get(jsonPointer(['proposals']));
    return mapData(edited as object, (key, entry) => {
      if (key === 'proposals' && root) return remaining(entry, root);
      if (key !== 'results' || !Array.isArray(entry)) return entry;
      return mapData(entry, (index, result) => {
        const gone = this.gone.get(jsonPointer(['results', Number(index), 'proposals']));
        return gone ? this.refined(result as Record<string, unknown>, gone) : result;
      });
    });
  }

  /**
   * One source's result without the drafts that cannot be read. `revised`
   * promises as many drafts as were asked for, so fewer make it `partial`, and
   * none `unable`. A constraint the seller did not meet stays the reason.
   */
  private refined(result: Record<string, unknown>, gone: Gone): Record<string, unknown> {
    const { proposals: drafts, reason_code, reason, ...rest } = result;
    const proposals = remaining(drafts, gone);
    const one = gone.indexes.size === 1;
    const why =
      `The seller did revise this proposal, but ${one ? 'a draft' : `${gone.indexes.size} drafts`} ` +
      `(${listed(this.idsOf(gone))}) ${one ? 'has' : 'have'} terms AdCP ${this.here} cannot carry. ` +
      readableIn(this.readers, partsOf(gone).flat(), one ? 'it' : 'them').said;
    const told = typeof reason === 'string' && reason ? `${reason} ${why}` : why;
    if (proposals.length > 0) {
      return {
        ...rest,
        outcome: 'partial',
        proposals,
        reason_code: reason_code ?? 'alternatives_unavailable',
        reason: told,
      };
    }
    const unmet =
      reason_code === 'constraint_unsatisfiable' &&
      (rest.unsatisfied_constraints !== undefined || rest.unsatisfied_product_changes !== undefined);
    return { ...rest, outcome: 'unable', reason_code: unmet ? reason_code : 'unsupported_dimension', reason: told };
  }

  /** The error the answer becomes when it holds no result the peer can read. */
  refusal(): WithheldNotice | undefined {
    const lists = [...this.gone.values()];
    if (lists.length === 0) return undefined;
    if (lists.some(gone => remaining(valueAt(this.payload, gone.list), gone).length > 0)) return undefined;
    const results = valueAt(this.payload, ['results']);
    // A result the seller itself could not revise is one the peer can read.
    if (this.toolName === 'refine_proposals' && Array.isArray(results) && results.length > lists.length)
      return undefined;
    const ids = lists.flatMap(gone => this.idsOf(gone));
    const one = ids.length === 1;
    const { retry, recovery, details } = this.retry(ids, lists.flatMap(partsOf));
    return {
      code: 'VERSION_UNSUPPORTED',
      message:
        `The seller made ${one ? 'a draft proposal' : `${ids.length} draft proposals`} (${listed(ids)}), but AdCP ` +
        `${this.here} cannot carry ${one ? 'its' : 'their'} terms as they were hashed. ${retry}`,
      recovery,
      field: this.toolName === 'refine_proposals' ? 'results' : 'proposals',
      details: { proposal_ids: ids, ...details },
    };
  }

  /** Where a retry gets the drafts, or as many of them as one release can carry. */
  private retry(
    ids: readonly string[],
    drafts: ReadonlyArray<readonly CoveredPart[]>
  ): Pick<WithheldNotice, 'recovery' | 'details'> & { retry: string } {
    const best = this.readers.best(drafts);
    if (!best) {
      return {
        retry: `No AdCP release this seller serves can carry ${ids.length === 1 ? 'it' : 'them'}, so do not retry.`,
        recovery: 'terminal',
        details: {},
      };
    }
    const carried = best.carried.map(index => drafts[index]!).flat();
    const condition = this.readers.known ? '' : ', if this seller serves it,';
    const some =
      best.carried.length === drafts.length
        ? '.'
        : ` to get ${listed(best.carried.map(index => ids[index]!))}. No release this seller serves can carry the rest with it.`;
    return {
      retry: `Retry at AdCP ${best.release}${condition} with a new idempotency_key${some}`,
      recovery: 'correctable',
      details: readableIn(this.readers, carried, 'them').details,
    };
  }

  /** What the peer is told about each draft that is left out of an answer that stays. */
  notices(): WithheldNotice[] {
    return [...this.gone.values()].flatMap(gone => {
      const field = jsonPath(gone.list);
      const parts = partsOf(gone);
      return this.idsOf(gone).map((id, index) => {
        const { said, recovery, details } = readableIn(this.readers, parts[index]!, 'it');
        return {
          code: 'VERSION_UNSUPPORTED',
          message:
            `Draft proposal ${id} was left out of ${field}. Its terms are covered by a digest and use something AdCP ` +
            `${this.here} does not define, so they cannot be sent as they were hashed. ${said}`,
          recovery,
          field,
          details: { proposal_id: id, ...details },
        };
      });
    });
  }

  private idsOf({ list, indexes }: Gone): string[] {
    return [...indexes].map(index => {
      const id = valueAt(this.payload, [...list, index, 'proposal_id']);
      return typeof id === 'string' ? id : jsonPath([...list, index]);
    });
  }
}

/** Everything a digest covers in each draft that is left out. */
function partsOf({ indexes, parts }: Gone): CoveredPart[][] {
  return [...indexes].map(index => parts.get(index)!);
}

function remaining(drafts: unknown, { indexes }: Gone): unknown[] {
  return (drafts as unknown[]).filter((_, index) => !indexes.has(index));
}
