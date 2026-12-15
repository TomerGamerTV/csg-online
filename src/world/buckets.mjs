// Routing buckets (dimensions): every player and entity is in one numbered bucket, 0 by default. Players only see
// entities, and (by default) events from resources, in their own bucket. Emits 'bucket' {id, from, to}.
import { EventEmitter } from 'node:events';

export const MAX_BUCKET = 0x7fffffff;
export const validBucket = (b) => Number.isSafeInteger(b) && b >= 0 && b <= MAX_BUCKET;

export class Buckets extends EventEmitter {
  #of = new Map();
  get(id) { return this.#of.get(id) ?? 0; }
  set(id, bucket) {
    if (!validBucket(bucket)) throw new Error(`bad bucket ${bucket}`);
    const from = this.get(id);
    if (bucket === 0) this.#of.delete(id); else this.#of.set(id, bucket);
    if (from !== bucket) this.emit('bucket', { id, from, to: bucket });
    return from !== bucket;
  }
  remove(id) { this.#of.delete(id); }
  // ids: the candidates (e.g. the connected players); those in `bucket`.
  in(bucket, ids) { return [...ids].filter((id) => this.get(id) === bucket); }
  same(a, b) { return this.get(a) === this.get(b); }
}
