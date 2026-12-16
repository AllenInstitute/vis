import { uniqueId, values } from 'lodash-es';

// pseudocode for a pattern I am seeing often:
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
the point where its safe (and performant) to reclaim the "readonly" memory is probably very far away.
a final point on case #2 - the memory is essentially write-once, read-many. that means we could "re-use" the memory if the value to write to it is identical, however there is a danger:
if the caller does write to the "readonly" memory with a shader (in a queued command), it would then be very risky to re-use the memory as described above, as the value in the buffer would
have an unexpected value at the time of re-use, having been cached via the content-hash of the original value. for this reason, its probably best to never re-use these buffers.

in case #3 - the intermediate results are much safer - because all reads and writes (with the exclusion of buffer-mapping) are in the same queue as the commands that use them. we still cant destroy() the
buffer until the submit - but we could re-use the intermediate buffer safely!

case #1 is not really important here - its memory is associated with the "thing" and thus its ownership has nothing to do with the process of dispatching work. cases 2 and 3
are memory that is NOT about "the thing" but is about the act of dispatching gpu work!

*/
type IntermediateGPUBuffer = GPUBuffer & { _TAG: 'intermediate' };
type ReadonlyGPUBuffer = GPUBuffer & { _TAG: 'readonly' };

/**
A pool of buffer memory, with a specific interface to support a common 'happy-path' pattern
we observe often in multipass compute workloads. A pool like this is best used with a single
command-encoder at a time - as of course that makes it easy(er) to reason about when it is safe
to release memory for re-use, because you can reason about the order in which underlying buffers
will be referenced in the commands you encode.
*/
export interface UtilityMemoryPool {
    /**
    request a buffer from the pool matching (or exceeding) the given @param desc.
    the buffers returned from this method should only be written to via a queued draw/dispatch -
    DO not use dev.queue.writeBuffer on a buffer returned via requestQueuedBuffer.
    */
    requestQueuedBuffer(desc: GPUBufferDescriptor): IntermediateGPUBuffer | undefined;
    /**
    release a buffer that was requested from this pool via requestQueuedBuffer. doing so marks the buffer
    as available for re-use. The ONLY thing making this re-use "safe" is is that all reads/writes are queued, and so the
    order of those writes is easy to reason about.
    */
    releaseQueuedBuffer(buffer: IntermediateGPUBuffer): void;
    // request a 'write-once, read many' buffer - best for small uniform values, written once per frame.
    // cannot be 'released' because that would result in a new write, were it to be re-used this frame.

    /**
    request a buffer from the queue, with an initial value to write.
    @param data the contents to write to the requested buffer
    @param the description of the buffer to request
    note that there is no mechanism by which to release this buffer for re-use. because its intended use is
    to be written to via dev.queue.writeBuffer(), it becomes impossible to safely re-use these buffers.
    */
    requestReadonlyBuffer(desc: GPUBufferDescriptor, data: ArrayBuffer): ReadonlyGPUBuffer | undefined;
}
/**
a very basic webGPU buffer pool. buffers may be requested and subsequently released back to the pool.
it is entirely up to the user to ensure that memory released back to the pool is actually safe to re-use.
*/
export interface GpuBufferPool {
    /**
     * @returns a buffer matching the given description. note that the size of the requested buffer may exceed the requested size, but it will not be less. return undefined if the request cannot be fulfilled.
     */
    request(desc: GPUBufferDescriptor): GPUBuffer | undefined;
    /**
     * release a buffer back to the pool, for immediate re-use. note that the released memory will NOT be destroyed, but rather marked as safe for re-use in response to a request.
     */
    release(buffer: GPUBuffer): boolean;
    /**
     * mark all previously loaned buffers from this pool as free for re-use.
     * its common to call this function after submitting a commandBuffer of commands that use the memory from this pool,
     * as that is when its always safe to re-use memory (in that writes to such memory cannot sneak in prior to the submitted commands).
     * this method can also be used as an "arena allocator" pattern - simply hand out buffers, never return them individually - just call reclaimAll
     * just after you submit the commands that use this pool's buffers.
     */
    reclaimAll(): void;
    /**
     * reclaim and destroy all memory in the pool.
     */
    destroyAll(): void;
}

export class SingleQueueMemoryPool implements UtilityMemoryPool {
    constructor(
        readonly dev: GPUDevice,
        readonly pool: GpuBufferPool
    ) {}
    // only safe to call after referenced memory has been submitted()!
    reclaimAll() {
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
        const buffer = this.pool.request(desc);
        if (!buffer) return undefined;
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
