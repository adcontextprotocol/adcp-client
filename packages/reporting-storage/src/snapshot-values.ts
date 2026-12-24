type SharedValue = {
  value: unknown;
  token: string;
  jsonBytes: number;
};

const TWO_BYTE_CHARACTER = /[^\u0000-\u00ff]/;
const STRING_OVERHEAD_BYTES = 16;
const ARRAY_OVERHEAD_BYTES = 32;
const OBJECT_OVERHEAD_BYTES = 24;
const REFERENCE_BYTES = 8;

export class SharedJsonValues {
  private readonly strings = new Map<string, SharedValue>();
  private readonly containers = new Map<string, SharedValue>();
  private readonly known = new WeakMap<object, SharedValue>();
  private sequence = 0;
  retainedBytes = 0;

  share<T>(value: T): T {
    return this.intern(value).value as T;
  }

  jsonBytes(value: unknown): number {
    return this.intern(value).jsonBytes;
  }

  releaseLookups(): void {
    this.strings.clear();
    this.containers.clear();
  }

  private intern(value: unknown): SharedValue {
    if (typeof value === 'string') return this.internString(value);
    if (typeof value !== 'object' || value === null) {
      const token = JSON.stringify(value) ?? 'null';
      return { value: token === 'null' ? null : value, token, jsonBytes: token.length };
    }
    const existing = this.known.get(value);
    if (existing) return existing;
    const { toJSON } = value as { toJSON?: unknown };
    if (typeof toJSON === 'function') return this.intern(toJSON.call(value));
    return Array.isArray(value) ? this.internArray(value) : this.internObject(value as Record<string, unknown>);
  }

  private internString(value: string): SharedValue {
    const existing = this.strings.get(value);
    if (existing) return existing;
    this.retainedBytes += STRING_OVERHEAD_BYTES + value.length * (TWO_BYTE_CHARACTER.test(value) ? 2 : 1);
    const shared = {
      value,
      token: `s${this.sequence++}`,
      jsonBytes: Buffer.byteLength(JSON.stringify(value), 'utf8'),
    };
    this.strings.set(value, shared);
    return shared;
  }

  private internArray(source: unknown[]): SharedValue {
    const items = Array.from(source, item => this.intern(item));
    const key = `a${items.map(item => item.token).join(',')}`;
    return (
      this.containers.get(key) ??
      this.remember(
        key,
        items.map(item => item.value),
        items.reduce((bytes, item) => bytes + item.jsonBytes, 2 + Math.max(0, items.length - 1)),
        ARRAY_OVERHEAD_BYTES + REFERENCE_BYTES * items.length
      )
    );
  }

  private internObject(source: Record<string, unknown>): SharedValue {
    const names: SharedValue[] = [];
    const members: SharedValue[] = [];
    for (const name of Object.keys(source)) {
      const member = source[name];
      if (member === undefined || typeof member === 'function' || typeof member === 'symbol') continue;
      names.push(this.internString(name));
      members.push(this.intern(member));
    }
    const key = `o${names.map((name, index) => `${name.token}:${members[index]!.token}`).join(',')}`;
    const existing = this.containers.get(key);
    if (existing) return existing;
    return this.remember(
      key,
      Object.fromEntries(names.map((name, index) => [name.value as string, members[index]!.value])),
      names.reduce(
        (bytes, name, index) => bytes + name.jsonBytes + 1 + members[index]!.jsonBytes,
        2 + Math.max(0, names.length - 1)
      ),
      OBJECT_OVERHEAD_BYTES + REFERENCE_BYTES * names.length
    );
  }

  private remember(key: string, value: object, jsonBytes: number, retainedBytes: number): SharedValue {
    const shared = { value: Object.freeze(value), token: `c${this.sequence++}`, jsonBytes };
    this.containers.set(key, shared);
    this.known.set(value, shared);
    this.retainedBytes += retainedBytes;
    return shared;
  }
}

export function mutableView<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).map(([name, member]) => [name, Array.isArray(member) ? member.slice() : member])
  ) as T;
}
