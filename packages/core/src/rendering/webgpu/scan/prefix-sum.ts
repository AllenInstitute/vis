import { map } from 'lodash-es';
import * as wgh from 'webgpu-utils';
import type { BufferHandle, ManagedCommandEncoder } from '../managed-encoder';

const code = /*wgsl */ `
  // blelloch block-based prefix sum //
  // with much inspiration from: https://yayo1.com/en/blog/webgpu-prefix-sum/
  // note however that our version is substantially different!

  // global data, referred to by utils //
  const WGSIZE = 32u;
  @group(0) @binding(0)
  var<storage, read_write> global_sum: array<u32>;

  // note: the global_sum array is accessed only within the given range -
  // however, the block_sums array must be sized to match that given range,
  // it is always written to at the following indexes: [0, ...(range.max-range.min)/WGSIZE ]
  @group(0) @binding(1)
  var<storage, read_write> block_sum: array<u32>;

  @group(0) @binding(2)
  var<uniform> range: vec2u;

  var<workgroup> local_sum: array<u32,32>;
  /// utils ///

  fn workgroupIndex(wid: vec3<u32>, num_wg: vec3<u32>) -> u32 {
      return wid.x + wid.y * num_wg.x + wid.z * (num_wg.x * num_wg.y);
  }

  // upsweep and downsweep are the names of the stages of the blelloch algorithm -
  // they refer to summing up a binary tree from the bottom, and then spreading the final value
  // back down, respectively

  fn upsweep(lid:u32){
      var step = 2u;
      while(step <= WGSIZE){
          let n = WGSIZE / step;
          if(lid < n){
              let index = (lid+1)*step - 1;
              let other = index-(step>>1);
              local_sum[index]+=local_sum[other];
          }
          workgroupBarrier();
          step = step<<1;
      }
  }
  fn downsweep(lid:u32){
      var step = WGSIZE;
      while(step >=2u){
          let n = WGSIZE / step;
          if(lid < n){
              let index = (lid+1)*step - 1;
              let prev = index - (step>>1);
              let pVal = local_sum[prev];
              local_sum[prev]=local_sum[index];
              local_sum[index]+=pVal;
          }
          workgroupBarrier();
          step = step>>1;
      }
  }

  fn localToGlobal(lid:u32,gid:u32){
      if(gid >= range.x && gid < range.y){
          global_sum[gid]=local_sum[lid];
      }
  }
  fn globalToLocal(lid:u32,gid:u32){
      local_sum[lid]=select(0, global_sum[gid], gid >= range.x && gid < range.y);
  }


  @compute @workgroup_size(32)
  fn exclusiveSum(
      @builtin(local_invocation_id) lIndex: vec3<u32>,
      @builtin(workgroup_id) wid: vec3<u32>,
      @builtin(num_workgroups) num_wg: vec3<u32>
  ){
      let lid = lIndex.x;
      let wg_linear = workgroupIndex(wid, num_wg);
      let block_base = wg_linear * WGSIZE;
      let gid = range.x + (block_base + lid);
      let span:u32 = range.y-range.x;
      let n_blocks = min(u32(ceil(f32(span)/f32(WGSIZE))), arrayLength(&block_sum));
      // copy global data to local for our private block sum
      globalToLocal(lid,gid);
      upsweep(lid);
      // make this into an exclusive sum - prepare for the downsweep:
      if(lid==0){
          if(wg_linear < n_blocks){
              block_sum[wg_linear]=local_sum[WGSIZE-1];
          }
          local_sum[WGSIZE-1]=0;
      }
      workgroupBarrier();
      downsweep(lid);
      localToGlobal(lid,gid);
  }

  @compute @workgroup_size(32)
  fn applyBlockSums(
      @builtin(local_invocation_id) lid: vec3<u32>,
      @builtin(workgroup_id) wid: vec3<u32>,
      @builtin(num_workgroups) num_wg: vec3<u32>
  ){
      // add the appropriate block sum to every value (within range)
      let span:u32 = range.y-range.x;
      let n_blocks = min(u32(ceil(f32(span)/f32(WGSIZE))), arrayLength(&block_sum));
      let wgid = workgroupIndex(wid, num_wg);
      if (wgid >= n_blocks) { return; }
      let gid = range.x + (wgid * WGSIZE) + lid.x;

      if(gid >= range.x && gid < range.y){
          global_sum[gid]+=block_sum[wgid];
      }
  }
`;

function scanPipe(dev: GPUDevice, module: GPUShaderModule, defs: wgh.ShaderDataDefinitions) {
    const entryPoint = 'exclusiveSum';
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
        label: 'exclusiveSum pipeline',
        compute: {
            module,
            entryPoint,
        },
        layout: pipeLayout,
    });
    return pipeline;
}
function blockSumPipe(dev: GPUDevice, module: GPUShaderModule, defs: wgh.ShaderDataDefinitions) {
    const entryPoint = 'applyBlockSums';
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
        label: 'applyBlockSums pipeline',
        compute: {
            module,
            entryPoint,
        },
        layout: pipeLayout,
    });
    return pipeline;
}
export function buildScanPipelines(dev: GPUDevice) {
    const module = dev.createShaderModule({ code, label: 'prefix sum scan' });

    const defs = wgh.makeShaderDataDefinitions(code);
    const scan = scanPipe(dev, module, defs);
    const block = blockSumPipe(dev, module, defs);

    return {
        exclusiveSumBlocks: { pipe: scan, defs },
        mergeBlocks: { pipe: block, defs },
    };
}

// so the pattern -
// compute the block-sums and do the first pass
// then - we have to add the block-sums to the data itself
// we cant do that though - the block-sums themselves must be exclusive sum'd
// thus, treat the blocksums as input, and recurse
// when its done, do the merge
// eg.
/*
fn sum(data){
  blockSums = alloc(data.length/WGSIZE)
  sum(blockSums); // mutates blocksums...
  mergeBlocks(data,blockSums);
  free(blockSums);
}
*/

/**
 * computes the exclusive sum of the given buffer, eg.
 * buffer = [3,1,5,7] produces the resulting buffer:
 * result = [0,3,4,9] - every result[i] is the sum of all values of buffer[0..i-1]
 * this is a building block for a number of useful parallel algorithms, including sorting, counting, performant filtering, and compaction
 * @param pass an open compute pass on which all work will be recorded. it will remain open upon the return of this function.
 * @param buffer - the input buffer of values to sum. note that the values will be mutated in place to become the result buffer.
 * @param range - the min index and max index (exclusive) over which to apply the algorithm
 */
export function exclusiveSum<T extends symbol>(
    gpu: {
        dev: GPUDevice;
        enc: ManagedCommandEncoder<T>;
        pipelines: ReturnType<typeof buildScanPipelines>;
    },
    data: { buffer: GPUBuffer | BufferHandle<T>; range: { min: number; max: number } }
) {
    const { dev, enc, pipelines } = gpu;
    const BLOCK = GPUBufferUsage.STORAGE;
    const UNI = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    // how much room do we need for the block sums?
    const { min, max } = data.range;
    const span = max - min;
    const nBlocks = Math.ceil(span / 32);
    const blockSums = enc.getBuffer({ size: 4 * nBlocks, usage: BLOCK });
    const rangeUni = enc.getBuffer({ size: 8, usage: UNI }, new Uint32Array([min, max]).buffer);
    if (!blockSums || !rangeUni) {
        // we failed to get our buffer... die!
        throw new Error('ugh out of memory I guess');
    }
    const bgL = pipelines.exclusiveSumBlocks.pipe.getBindGroupLayout(0);
    const bg0 = enc.createBindGroup({
        layout: bgL,
        label: `exclusive sum ${min}->${max}`,
        entries: [
            { binding: 0, resource: data.buffer },
            { binding: 1, resource: blockSums },
            { binding: 2, resource: rangeUni },
        ],
    });
    enc.enqueue({
        kind: 'computePass',
        commands: [
            { cmd: 'setPipeline', params: [pipelines.exclusiveSumBlocks.pipe] },
            { cmd: 'setBindGroup', params: [0, bg0] },
            { cmd: 'dispatchWorkgroups', params: [nBlocks] },
        ],
    });
    // the base case of the recursion is that the thing we just did fit into a single block - in which case, its done!
    if (nBlocks === 1) {
        return;
    }
    // now do it again, but on the blockSums
    exclusiveSum(gpu, { buffer: blockSums, range: { min: 0, max: nBlocks } }); // mutates blockSums - its now the exclusiveSum of the blocksums
    enc.enqueue({
        kind: 'computePass',
        commands: [
            { cmd: 'setPipeline', params: [pipelines.mergeBlocks.pipe] },
            { cmd: 'setBindGroup', params: [0, bg0] },
            { cmd: 'dispatchWorkgroups', params: [nBlocks] },
        ],
    });
}
