import * as wgh from 'webgpu-utils';
import { buildScanPipelines, exclusiveSum } from './prefix-sum';
import { map } from 'lodash-es';
import type { BufferHandle, ManagedCommandEncoder } from '../managed-encoder';
const code = /*wgsl */ `
  // we want to count runs of =value'd elements
  @group(0) @binding(0)
  var<storage, read_write> data: array<i32>;
  @group(0) @binding(1)
  var<storage, read_write> pred: array<u32>;
  @group(0) @binding(2)
  var<uniform> range: vec2u;

  @group(1) @binding(0)
  var<storage, read_write> results: array<vec2i>; // {value,startIndex}

  @compute @workgroup_size(32)
  fn mapPredicate(@builtin(global_invocation_id) gIndex: vec3<u32>)
      {
      let gid = gIndex.x + range.x;
      if(gid<range.y){
          let predicateResult: bool = gid==range.x || data[gid]!=data[gid-1];
          // 1 on the first element, or if this element is not equal to its predecessor
          // 0 else
          pred[gid]=u32(predicateResult);
          // we're gonna do a prefix-sum on these later - so using a full 32bit int is fine here
      }
  }

  // assuming we've done a exclusive prefix sum
  @compute @workgroup_size(32)
  fn compactRunCounts(@builtin(global_invocation_id) gIndex: vec3<u32>)
      {
      let i = range.x+gIndex.x;
      // we're re-using the name "pred" - but in this case it MUST be the
      // exclusive-sum of the results of mapPredicate (1s and 0s indicating the predicate result)
      if(i < range.y && pred[i]!=pred[i+1]){
          let v = vec2i(data[i],i32(i));
         results[pred[i]]=v;
      }
  }

  `;
function predPipe(dev: GPUDevice, module: GPUShaderModule, defs: wgh.ShaderDataDefinitions) {
    const entryPoint = 'mapPredicate';
    const desc: wgh.PipelineDescriptor = {
        compute: {
            entryPoint,
        },
    };
    const layouts = wgh.makeBindGroupLayoutDescriptors(defs, desc);
    const pipeLayout: GPUPipelineLayout = dev.createPipelineLayout({
        bindGroupLayouts: map(layouts, (d) => dev.createBindGroupLayout(d)),
    });
    const pipeline = dev.createComputePipeline({
        label: 'mapPredicate pipeline',
        compute: {
            module,
            entryPoint,
        },
        layout: pipeLayout,
    });
    return pipeline;
}
function compactRunStartsPipe(dev: GPUDevice, module: GPUShaderModule, defs: wgh.ShaderDataDefinitions) {
    const entryPoint = 'compactRunCounts';
    const desc: wgh.PipelineDescriptor = {
        compute: {
            entryPoint,
        },
    };
    const layouts = wgh.makeBindGroupLayoutDescriptors(defs, desc);
    const pipeLayout: GPUPipelineLayout = dev.createPipelineLayout({
        bindGroupLayouts: map(layouts, (d) => dev.createBindGroupLayout(d)),
    });
    const pipeline = dev.createComputePipeline({
        label: 'compactRunStarts pipeline',
        compute: {
            module,
            entryPoint,
        },
        layout: pipeLayout,
    });
    return pipeline;
}

export function buildRunStartPipeline(dev: GPUDevice) {
    const module = dev.createShaderModule({ code, label: 'prefix sum scan' });

    const defs = wgh.makeShaderDataDefinitions(code);
    const pred = predPipe(dev, module, defs);
    const compact = compactRunStartsPipe(dev, module, defs);

    return {
        markFirstIndex: { pipe: pred, defs },
        compactIndexes: { pipe: compact, defs },
    };
}

export function firstIndexesOfDistinctValues<T extends symbol>(
    gpu: {
        dev: GPUDevice;
        enc: ManagedCommandEncoder<T>;
        pipelines: ReturnType<typeof buildRunStartPipeline> & ReturnType<typeof buildScanPipelines>;
    },
    // the sorted data, we want to know where each run of identical values starts (by zero based index)
    sortedData: GPUBuffer | BufferHandle<T>,
    range: { min: number; max: number },
    // a buffer that will be mutated to contain 2 elements per input element - formatted as pairs of [key,first_index_of_key]
    distinctValueIndexPairs: GPUBuffer
) {
    const { dev, enc, pipelines } = gpu;
    const pred = enc.getBuffer({
        size: sortedData.size,
        usage: GPUBufferUsage.STORAGE,
        label: 'predicate results',
    });
    const rangeUni = enc.getBuffer(
        {
            size: 8,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
            label: 'range uni for first-index-counting',
        },
        new Uint32Array([range.min, range.max]).buffer
    );
    const bg0L = pipelines.markFirstIndex.pipe.getBindGroupLayout(0);
    const bg1L = pipelines.compactIndexes.pipe.getBindGroupLayout(1);
    const elems = sortedData.size / 4;
    const wgs = Math.ceil(elems / 32);
    if (pred && rangeUni) {
        const bg0 = enc.createBindGroup({
            layout: bg0L,
            label: `data and pred bindings`,
            entries: [
                { binding: 0, resource: sortedData },
                { binding: 1, resource: pred },
                { binding: 2, resource: rangeUni },
            ],
        });
        const bg1 = enc.createBindGroup({ layout: bg1L, entries: [{ binding: 0, resource: distinctValueIndexPairs }] });
        enc.enqueue({
            kind: 'computePass',
            commands: [
                { cmd: 'setPipeline', params: [pipelines.markFirstIndex.pipe] },
                { cmd: 'setBindGroup', params: [0, bg0] },
                { cmd: 'dispatchWorkgroups', params: [wgs] },
            ],
        });
        // pass.setPipeline(pipelines.markFirstIndex.pipe);
        // pass.setBindGroup(0, bg0);
        // pass.dispatchWorkgroups(wgs);
        // ok... now do a prefix-sum on the predicate buffer! wooo!
        exclusiveSum(gpu, { buffer: pred, range });
        // now -
        enc.enqueue({
            kind: 'computePass',
            commands: [
                { cmd: 'setPipeline', params: [pipelines.compactIndexes.pipe] },
                { cmd: 'setBindGroup', params: [0, bg0] },
                { cmd: 'setBindGroup', params: [1, bg1] },
                { cmd: 'dispatchWorkgroups', params: [wgs] },
            ],
        });
        // pass.setPipeline(pipelines.compactIndexes.pipe);
        // pass.setBindGroup(0, bg0);
        // pass.setBindGroup(1, bg1);
        // pass.dispatchWorkgroups(wgs);
        // pool.releaseQueuedBuffer(pred);
    }
}
