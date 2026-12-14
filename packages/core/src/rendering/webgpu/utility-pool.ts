/// an interface that helps with a common pattern we see in memory use for webgpu ///

import { uniqueId, values } from 'lodash-es';

// pseudocode!
/*
pass = encoder.beginPass()
for(thing in whatever) {
  uniform = createBuffer(...)
  writeBuffer(uniform, thing.stuff)
  intermediateResults = createBuffer(...)
  bindings...
  setPipeline(FirstPass)
  dispatchOrDraw() -> mutates intermediateResults
  setPipeline(SecondPass)
  dispatchOrDraw() --> reads intermediateResults, maybe writes somewhere global, whatever
}
pass.end()


the pattern to observe is three categories of allocation:
1. memory that was pre-allocated, and is associated with the "thing" we render - allocation not shown above
2. allocating memory for a uniform, usually a small value, and critically - its WRITTEN to by the CPU using dev.queue.writeBuffer
3. allocating memory for intermediate results (often, to store the results of a compute pass). it is NEVER written to by the CPU

the difference between #2 and #3 is very important - writes to memory from the CPU are not ordered with the commands being encoded - (and trying to make them queued is a fools errand)
that means every writeBuffer call happens before the pass even starts.
even after the pass.end() call - the memory allocated for uniforms in this way is still in peril - we cant free it until the pass has been submitted.
because calling submit is the last "expensive" call in webGPU, we try to pile work into encoders, and only submit as little as possible - that means
the point where its safe (and performant) to reclaim the uniform memory is probably very far away.
a final point on case #2 - the memory is essentially write-once, read-many. that means we could "re-use" the memory if the value to write to it is identical.

in case #3 - the intermediate results are much safer - because all reads and writes (with the exclusion of buffer-mapping) are in the same queue as the commands that use them. we still cant destroy() the
buffer until the submit - but we could re-use the intermediate buffer safely!

case #1 is not really important here - its memory is associated with the "thing" and thus its ownership has nothing to do with the process of dispatching work. cases 2 and 3
are memory that is NOT about "the thing" but is about the act of dispatching gpu work!

*/
type IntermediateGPUBuffer = GPUBuffer & { _TAG: 'intermediate' };
type ReadonlyGPUBuffer = GPUBuffer & { _TAG: 'readonly' };

// hmmm
type CacheEntry<T> = { item: T | undefined; tree: RadixTreeCache<T> };
type RadixTreeCache<T> = Record<number, CacheEntry<T>>;
const CACHE_LIMIT = 1000;
class Cache<K, T> {
    private cache: RadixTreeCache<T>;
    private cachedCount: number;
    constructor(readonly getDigit: (k: K, digit: number) => number | null) {
        this.cache = {};
        this.cachedCount = 0;
    }
    get(k: K): T | undefined {
        let i = 0;
        let v = this.getDigit(k, 0);
        if (v === null) return undefined;
        let level = this.cache;
        for (i = 0; i < 16; i++) {
            const next = this.getDigit(k, i + 1);
            const sub = level[v];
            if (sub) {
                if (next === null) {
                    return sub.item;
                }
                level = sub.tree;
                v = next;
            } else {
                return undefined;
            }
        }
        return undefined;
    }
    add(k: K, t: T) {
        let level = this.cache;
        if (this.cachedCount > CACHE_LIMIT) {
            return false;
        }
        let i = 0;
        let v = this.getDigit(k, 0);
        if (v == null) {
            // if the first digit is null, we cant cache it...
            return false;
        }
        for (i; i < 16; i++) {
            const next = this.getDigit(k, i + 1);
            if (next === null) {
                // stop here
                const cur = level[v];
                level[v] = { ...cur, item: t, tree: { ...cur?.tree } };
                this.cachedCount += 1;
                return true;
            } else {
                // mutate level, which is an alias of this.cache (or some subtree of that)
                let cur = level[v];
                if (!cur) {
                    level[v] = { item: undefined, tree: {} };
                    cur = level[v];
                }
                v = next;
                level = cur.tree;
            }
        }
        return false; // dug too deep - stop now.
    }
}
// function add<T>(getDigit: (t:T,i:number)=>number, cache:RadixTreeCache<T>, item:T):
/**
A pool of buffer memory, with a specific interface to support a common 'happy-path' pattern
we observe often in multipass compute workloads. A pool like this is best used with a single
command-encoder at a time - as of course that makes it easy(er) to reason about when it is safe
to release memory for re-use, because you can reason about the order in which underlying buffers
will be referenced in the commands you encode.
*/
export interface UtilityMemoryPool {
    // request an "intermediate" buffer - dont try to write it from the cpu with writebuffer
    // this buffer can be released and then re-used safely.
    requestQueuedBuffer(desc: GPUBufferDescriptor): IntermediateGPUBuffer | undefined;
    // release an intermediate buffer, so that it may be re-used within the current queue of work
    releaseQueuedBuffer(buffer: IntermediateGPUBuffer): void;
    // request a 'write-once, read many' buffer - best for small uniform values, written once per frame.
    // cannot be 'released' because that would result in a new write, were it to be re-used this frame.
    requestReadonlyBuffer(desc: GPUBufferDescriptor, data: ArrayBuffer): ReadonlyGPUBuffer | undefined;
}

export interface GpuBufferPool {
    // try to fulfill the requested buffer, using pooled resources
    request(desc: GPUBufferDescriptor): GPUBuffer | undefined;
    // release a buffer back to the pool, for immediate re-use. note that the released memory will NOT be destroyed - meaning it is
    // not an immediate error if release is called before commands referencing pooled memory are submitted.
    release(buffer: GPUBuffer): boolean;
    // mark all memory as reclaimed, regardless of caller's remembering to call release individually.
    reclaimAll(): void;
    destroyAll(): void;
}

export class SingleQueueMemoryPool implements UtilityMemoryPool {
    private cachedSmallBuffers: Cache<Uint32Array, ReadonlyGPUBuffer>;
    constructor(
        readonly dev: GPUDevice,
        readonly pool: GpuBufferPool
    ) {
        this.cachedSmallBuffers = new Cache<Uint32Array, ReadonlyGPUBuffer>(
            (contents: Uint32Array, i: number) => contents[i] ?? null
        );
    }
    // only safe to call after referenced memory has been submitted()!
    reclaimAll() {
        this.cachedSmallBuffers = new Cache<Uint32Array, ReadonlyGPUBuffer>(
            (contents: Uint32Array, i: number) => contents[i] ?? null
        );
        this.pool.reclaimAll();
    }
    destroy() {
        this.pool.reclaimAll();
        this.pool.destroyAll();
    }
    requestQueuedBuffer(desc: GPUBufferDescriptor): IntermediateGPUBuffer | undefined {
        const buffer = this.pool.request(desc);
        if (!buffer) return undefined;

        return buffer as IntermediateGPUBuffer; // the lie is the point - this is not to be checked at runtime!
    }
    releaseQueuedBuffer(buffer: IntermediateGPUBuffer): void {
        this.pool.release(buffer);
    }
    requestReadonlyBuffer(desc: GPUBufferDescriptor, data: ArrayBuffer): ReadonlyGPUBuffer | undefined {
        // convert the contents of the buffer to write to the gpu to a string (so we can cache it easy), but only if the contents are pretty short
        // TODO - this did not work at all!
        const key = data.byteLength < 16 * 4 ? new Uint32Array(data) : undefined;
        if (key) {
            const cached = this.cachedSmallBuffers.get(key);
            if (cached) return cached;
        }

        const buffer = this.pool.request(desc);
        if (!buffer) return undefined;
        if (key) {
            this.cachedSmallBuffers.add(key, buffer as ReadonlyGPUBuffer);
        }
        this.dev.queue.writeBuffer(buffer, 0, data);
        return buffer as ReadonlyGPUBuffer; // the lie is the point - this is not to be checked at runtime!
    }
}

// these are private utilities for our very simple buffer pool //

function poolKey(desc: { size: number; usage: number }) {
    const { size, usage } = desc;
    return `${size}|${usage}`;
}
function makePool(device: GPUDevice, size: number, usage: number) {
    const available = new Set<GPUBuffer>();
    const outstanding = new Set<GPUBuffer>();
    return {
        requestBuffer: (label: string = '') => {
            if (available.size > 0) {
                for (const buf of available) {
                    available.delete(buf);
                    outstanding.add(buf);
                    return buf;
                }
            }
            const b = device.createBuffer({ size, usage, label: uniqueId('pooled_') + label });
            outstanding.add(b);
            return b;
        },
        release: (b: GPUBuffer) => {
            if (outstanding.has(b)) {
                outstanding.delete(b);
                available.add(b);
                return true;
            }
            return false;
        },
        reclaimAll: () => {
            for (const b of outstanding) {
                available.add(b);
            }
            outstanding.clear();
        },
        destroy() {
            for (const a of available) {
                a.destroy();
            }
            for (const o of outstanding) {
                o.destroy();
            }
            available.clear();
            outstanding.clear();
        },
    };
}
// a super basic pool for buffers
export class BasicBufferPool implements GpuBufferPool {
    private pools: Record<string, ReturnType<typeof makePool>>;
    private outstanding: Map<GPUBuffer, string>;
    constructor(readonly device: GPUDevice) {
        this.pools = {};
        this.outstanding = new Map();
    }
    private getOrCreatePool(desc: GPUBufferDescriptor) {
        const bucketedSize = Math.max(16, 2 ** Math.ceil(Math.log2(desc.size)));
        const key = poolKey({ ...desc, size: bucketedSize });
        if (!this.pools[key]) {
            this.pools[key] = makePool(this.device, bucketedSize, desc.usage);
        }
        return this.pools[key]!;
    }

    request(desc: GPUBufferDescriptor): GPUBuffer | undefined {
        const pool = this.getOrCreatePool(desc);
        const key = poolKey(desc);
        const buffer = pool.requestBuffer();
        if (buffer) {
            this.outstanding.set(buffer, key);
        }
        return buffer;
    }
    release(buffer: GPUBuffer): boolean {
        const poolKey = this.outstanding.get(buffer);
        if (!poolKey || !this.pools[poolKey]) {
            return false;
        }
        return this.pools[poolKey]!.release(buffer);
    }
    reclaimAll(): void {
        for (const pool of values(this.pools)) {
            pool.reclaimAll();
        }
    }
    destroyAll() {
        this.reclaimAll();
        for (const pool of values(this.pools)) {
            pool.destroy();
        }
        this.pools = {};
    }
}
