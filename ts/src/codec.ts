import { type Address, type Hex, getAddress } from "viem";
import { address, array, bytesHex, object, text, uint, word } from "./json.js";

/**
 * One JSON value's strict reader and its writer; `at` is the value's path in errors. A format is declared
 * once as a `table` of codecs, and its writer, reader and exact key set all derive from that table.
 */
export type Codec<T> = {
  read(v: unknown, at: string): T;
  write(v: T, at: string): unknown;
  /** The key may be absent: an absent key reads as `undefined`, and `undefined` writes no key. */
  optional?: true;
  /** Read, when present, before the key set is checked, so a file of another layout version reports its version. */
  first?: true;
};

export type Fields = Record<string, Codec<any>>;
type Value<C> = C extends { read(v: unknown, at: string): infer T } ? T : never;
type OptionalKey<F> = { [K in keyof F]: F[K] extends { optional: true } ? K : never }[keyof F];
export type Shape<F extends Fields> =
  & { [K in Exclude<keyof F, OptionalKey<F>>]: Value<F[K]> }
  & { [K in OptionalKey<F>]?: Exclude<Value<F[K]>, undefined> };

const asIs = <T>(v: T) => v;
const lower = (v: Hex) => v.toLowerCase() as Hex;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Leaf codecs. Each writer emits exactly what it is given unless its name says otherwise, so a format keeps
 * the bytes its hand-written writer produced: `checksummed` and `lower*` normalize, the rest pass through.
 */
export const field = {
  uint: { read: uint, write: (v: bigint) => v.toString() } as Codec<bigint>,
  text: { read: text, write: asIs } as Codec<string>,
  boolean: {
    read(v, at) {
      if (typeof v !== "boolean") throw new Error(`${at}: not a boolean`);
      return v;
    },
    write: asIs,
  } as Codec<boolean>,
  address: { read: address, write: asIs } as Codec<Address>,
  bytes: { read: bytesHex, write: asIs } as Codec<Hex>,
  word: { read: word, write: asIs } as Codec<Hex>,
  checksummed: { read: address, write: (v: Address) => getAddress(v) } as Codec<Address>,
  lowerBytes: { read: bytesHex, write: lower } as Codec<Hex>,
  lowerWord: { read: word, write: lower } as Codec<Hex>,
};

/**
 * An object with exactly `fields`' keys, written in their declaration order. The order is part of the
 * format: for files Solidity re-serializes or hashes, it is a byte-level contract.
 */
export function table<F extends Fields>(fields: F): Codec<Shape<F>> {
  const entries = Object.entries(fields);
  const keys = entries.filter(([, c]) => !c.optional).map(([k]) => k);
  const optional = entries.filter(([, c]) => c.optional).map(([k]) => k);
  const each = (at: string, value: (k: string, c: Codec<unknown>, at: string) => unknown) =>
    Object.fromEntries(entries.flatMap(([k, c]) => {
      const v = value(k, c, `${at}.${k}`);
      return v === undefined ? [] : [[k, v]];
    }));
  return {
    read(v, at) {
      if (isRecord(v)) for (const [k, c] of entries) if (c.first && Object.hasOwn(v, k)) c.read(v[k], `${at}.${k}`);
      const o = object(v, keys, at, optional);
      return each(at, (k, c, at) => c.read(o[k], at)) as Shape<F>;
    },
    write: (v, at) => each(at, (k, c, at) => c.write((v as Record<string, unknown>)[k], at)),
  };
}

export function list<T>(item: Codec<T>): Codec<T[]> {
  return {
    read: (v, at) => array(v, at, (x, at) => item.read(x, at)),
    write: (v, at) => v.map((x, i) => item.write(x, `${at}[${i}]`)),
  };
}

export function optional<T>(c: Codec<T>): Codec<T | undefined> & { optional: true } {
  return {
    optional: true,
    read: (v, at) => (v === undefined ? undefined : c.read(v, at)),
    write: (v, at) => (v === undefined ? undefined : c.write(v, at)),
  };
}

/** A key always present, holding `null` when the value is absent. */
export function nullable<T>(c: Codec<T>): Codec<T | undefined> {
  return {
    read: (v, at) => (v === null ? undefined : c.read(v, at)),
    write: (v, at) => (v == null ? null : c.write(v, at)),
  };
}

/** A fixed value such as a layout version, read only when equal and written as given. */
export function constant<const T extends string | number>(value: T, what: string): Codec<T> {
  return {
    first: true,
    read(v, at) {
      if (v !== value) throw new Error(`${at}: unsupported ${what} ${JSON.stringify(v)}`);
      return value;
    },
    write: asIs,
  };
}

/** `c` with its value reshaped after reading and before writing. */
export function mapped<A, B>(c: Codec<A>, read: (a: A, at: string) => B, write: (b: B) => A): Codec<B> {
  return { read: (v, at) => read(c.read(v, at), at), write: (v, at) => c.write(write(v), at) };
}

export function pick<F extends Fields, K extends keyof F>(fields: F, ...keys: K[]): Pick<F, K> {
  return Object.fromEntries(keys.map((k) => [k, fields[k]])) as Pick<F, K>;
}

export function omit<F extends Fields, K extends keyof F>(fields: F, ...keys: K[]): Omit<F, K> {
  return Object.fromEntries(Object.entries(fields).filter(([k]) => !keys.includes(k as K))) as Omit<F, K>;
}

/** `[{"target","value","data"}]`, the layout `Call` takes in every SDK file. */
export const calls = list(table({ target: field.checksummed, value: field.uint, data: field.lowerBytes }));
