// after doing a bunch of webGPU, I observe the following patterns //

import { map } from 'lodash-es';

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
2. allocating memory for a uniform, usually a small value, and critically - its WRITTEN to by the CPU using writeBuffer
3. allocating memory for intermediate results (often, to store the results of a compute pass). it is NEVER written to by the CPU

the difference between #2 and #3 is very important - writes to memory from the CPU are not queued (and trying to make them queued is a fools errand)
that means every writeBuffer call happens before the pass even starts.
even after the pass.end() call - the memory allocated for uniforms in this way is still in peril - we cant free it until the pass has been submitted.
because calling submit is the last "expensive" call in webGPU, we try to pile work into encoders, and only submit as little as possible - that means
the point where its safe (and performant) to reclaim the uniform memory is probably very far away.
a final point on case #2 - the memory is essentially write-once, read-many. that means we could "re-use" the memory if the value to write to it is identical.

in case #3 - the intermediate results are much safer - because all reads and writes (with the exclusion of buffer-mapping) are queued. we still cant destroy() the
buffer until the submit - but we could re-use the intermediate buffer safely!

case #1 is not really important here - its memory is associated with the "thing" and thus its ownership has nothing to do with the process of dispatching work. cases 2 and 3
are memory that is NOT about "the thing" but is about the act of dispatching gpu work!

*/

// given the thoughts above, I propose a light wrapper around a command encoder - it will bundle an encoder & memory pool - the memory in the pool will be scoped to the life
// of the encoder - meaning we can release it when myEncoder.finish() is called.
// the pool will have separate interfaces for cases 2 and 3

// use a nominal tag to prevent returning different "types" of buffers...
type IntermediateGPUBuffer = GPUBuffer & { _TAG: 'intermediate' };
type ReadonlyGPUBuffer = GPUBuffer & { _TAG: 'readonly' };

export interface GpuBufferPool {
    request(desc: GPUBufferDescriptor): GPUBuffer | undefined;
    release(buffer: GPUBuffer): boolean;
    reclaimAll(): void;
}
export class EncoderWithMemory {
    private enc: GPUCommandEncoder;
    constructor(
        private readonly dev: GPUDevice,
        private readonly pool: GpuBufferPool
    ) {
        this.enc = dev.createCommandEncoder();
    }
    get encoder() {
        // the encoder has a bunch of important stuff -
        // like copyBufferToBuffer - we could implement the GPUCommandEncoder interface
        // but that would require a bunch of boilerplate... which is fine I guess...
        // the alternative is this escape hatch - dear user I trust you!
        return this.enc;
    }
    private release() {
        this.pool.reclaimAll();
    }
    beginRenderPass(desc: GPURenderPassDescriptor) {
        return this.enc.beginRenderPass(desc);
    }
    beginComputePass(desc?: GPUComputePassDescriptor) {
        return this.enc.beginComputePass(desc);
    }
    // Caution! do not write to this buffer from the CPU
    // if the returned buffer is released back to this system,
    // it may be re-used in the event of a later call with the same descriptor
    // that means only the last cpu-write to it will be visible when commands are finally submitted
    // this request method is intended for gpu-only intermediate values!
    requestQueuedBuffer(desc: GPUBufferDescriptor): IntermediateGPUBuffer | undefined {
        const buffer = this.pool.request(desc);
        if (!buffer) return undefined;
        return buffer as IntermediateGPUBuffer; // the lie is the point - this is not to be checked at runtime!
    }
    // return the intermediate buffer to the internal pool
    // meaning it may be loaned out again by a future call to
    // requestQueuedBuffer()
    releaseQueuedBuffer(buffer: IntermediateGPUBuffer) {
        this.pool.release(buffer);
    }
    // return a buffer that shall be written to once only, upon request
    // note that an identical request may return an aliased buffer,in which case the write is skipped
    // Caution! be careful binding buffers returned from this request method to a slot that will be written to by the gpu -
    // aliasing a buffer to read and read_write slots may result in invalid bindings, or incoherent memory contents!
    requestReadonlyBuffer(
        desc: GPUBufferDescriptor,
        bufferOffset: number,
        data: ArrayBuffer,
        dataOffset?: number,
        size?: number
    ): ReadonlyGPUBuffer | undefined {
        // we could return undefined if the requested buffer isn't cpu-writable
        // but that would could be misconstrued as being out of memory - so just let it fail the normal way!
        // TODO - implement a safe, performant, value_equal check on already-loaned readonly buffers, and alias them in the event of identical requests
        const buffer = this.pool.request(desc);
        if (!buffer) return undefined;

        this.dev.queue.writeBuffer(buffer, bufferOffset, data, dataOffset, size);
        return buffer as ReadonlyGPUBuffer; // the lie is the point - this is not to be checked at runtime!
    }
    // the only safe time to release a 'readonly' buffer is after submit has been called!

    submit(
        before: ReadonlyArray<EncoderWithMemory | GPUCommandEncoder>,
        after: ReadonlyArray<EncoderWithMemory | GPUCommandEncoder>
    ) {
        // get all the encoders out...
        const first = map(before, (o) => (o instanceof EncoderWithMemory ? o.enc.finish() : o.finish()));
        const last = map(after, (o) => (o instanceof EncoderWithMemory ? o.enc.finish() : o.finish()));
        this.dev.queue.submit([...first, this.enc.finish(), ...last]);
        // free all the things!
        before.forEach((e) => {
            if (e instanceof EncoderWithMemory) e.release();
        });
        after.forEach((e) => {
            if (e instanceof EncoderWithMemory) e.release();
        });
        this.release();
    }
}
