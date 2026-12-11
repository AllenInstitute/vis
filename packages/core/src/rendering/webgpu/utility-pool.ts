/// an interface that helps with a common pattern we see in memory use for webgpu ///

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
    requestReadonlyBuffer(
        desc: GPUBufferDescriptor,
        bufferOffset: number,
        data: ArrayBuffer,
        dataOffset?: number,
        size?: number
    ): ReadonlyGPUBuffer | undefined;
}

export interface GpuBufferPool {
    // try to fulfill the requested buffer, using pooled resources
    request(desc: GPUBufferDescriptor): GPUBuffer | undefined;
    // release a buffer back to the pool, for immediate re-use. note that the released memory will NOT be destroyed - meaning it is
    // not an immediate error if this is called before commands referencing pooled memory are submitted.
    release(buffer: GPUBuffer): boolean;
    // mark all memory as reclaimed, regardless of caller's remembering to call release individually.
    reclaimAll(): void;
}
