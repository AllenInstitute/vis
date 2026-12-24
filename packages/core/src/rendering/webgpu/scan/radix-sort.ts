import * as wgh from 'webgpu-utils';
import { exclusiveSum, type buildScanPipelines } from './prefix-sum';
import { map } from 'lodash-es';
import { type ManagedCommandEncoder, type ManagedBindGroup, type BufferHandle } from '../managed-encoder';
// so to do the radix sort, this is the general pattern
// 1. run the radix_sort shader - it builds local_prefix_sums and
// block sums
// 2. run the "real" prefix_sum pipeline on the produced block_sums
// 3. run the re-order pipeline - the updated (prefix-summed) block_sums
// is used to determine the new order of the original input
// do this for every 2-bits in the bit_count... (eg 32bits --> 16 passes of the above 3 steps)

const code = /* wgsl */ `
  // this is a 4-way radix sort shader...
  // tbh, I dont completely understand it - and its mostly adapted from:
  // I hope by re-implementing it and fixing that version's rather strange choices,
  // I will come to understand what exactly is going on in here

  @group(0) @binding(0)
  var<storage,read> input: array<u32>;

  @group(0) @binding(1)
  var<storage,read_write> local_prefix_sums: array<u32>;

  @group(0) @binding(2)
  var<storage, read_write> block_sums: array<u32>;

  @group(0) @binding(3)
  var<storage, read_write> output_keys: array<u32>;

  @group(0) @binding(4)
  var<storage, read> input_values: array<u32>;
  @group(0) @binding(5)
  var<storage, read_write> output_values: array<u32>;


  @group(1) @binding(0)
  var<uniform> currentBit: u32;
  // first question - why do we have both block_sums and local_prefix_sums ?
  // are those not the same thing?
  // usually "local" things are workgroup scoped.. thats another curiosity...

  const WGSize = 32;
  // our local buffer here is 2 values per thread... plus 2?
  var<workgroup> wgPrefixSum: array<u32, 66>;

  @compute @workgroup_size(32)
  fn radixSort(
      @builtin(workgroup_id) wgId: vec3<u32>,
      @builtin(num_workgroups) wgDim: vec3<u32>,
      @builtin(local_invocation_index) lId: u32,
      ){
          let wgIndex = wgId.x;// + (wgId.y*wgDim.z); // todo - this would make much more sense if we just did flat values?
          let wId = wgIndex * WGSize;
          let gId = wId+lId; // our workgroup index * wgSize + local id ==> global id - which is a builtin, if we want it...
          let wgCount = wgDim.x*wgDim.y*wgDim.z;
          // now the fun part:
          let elem = select(0,input[gId],gId < arrayLength(&input));
          let bits: u32 = (elem >> currentBit) & 0x3; // 0x3 == ...00011 , so 0 throug 4 in binary...

          var bit_prefix_sums = array<u32,4>(0,0,0,0); // this is the "4-way" part?

          var FinalThread: u32 = 0xffffffff;
          if(wgIndex < wgCount){
              FinalThread = min(WGSize,arrayLength(&input)-wId)-1;
          }

          let TPW:u32 = WGSize+ 1;
          var swapOffset:u32=0;
          var inOffset: u32 = lId;
          var outOffset: u32=lId+TPW;

          for(var b:u32 = 0;b<4;b++){
              // the local prefix gets masked, based on the current bit(s) of the current value (elem)
              let bitmask:u32 = select(0u,1u, bits==b);
              wgPrefixSum[inOffset+1]=bitmask;
              workgroupBarrier();

              var prefixSum: u32=0;
              // do a prefix sum over our block...
              // is this the upsweep? its confusing due to the offsets...
              for(var offset:u32=1;offset<WGSize;offset*=2){
                  if(lId >= offset){
                      prefixSum = wgPrefixSum[inOffset] + wgPrefixSum[inOffset-offset];
                  } else {
                      prefixSum = wgPrefixSum[inOffset];
                  }
                  wgPrefixSum[outOffset] = prefixSum;
                  // swap buffers...
                  // so the wgPrefixSum is twice the size it needs to be
                  // every round, we write to either the bottom half or the top...
                  // so it seems most of the confusing stuff is kinda just about hiding
                  // two buffers in one long buffer...
                  outOffset=inOffset;
                  swapOffset=TPW-swapOffset;
                  inOffset=lId+swapOffset;
                  workgroupBarrier();
              }
              // now store that final sum for the current bit...
              bit_prefix_sums[b]=prefixSum;

              if(lId==FinalThread){
                  // store our block sum to global memory...
                  let total = prefixSum+bitmask;
                  block_sums[b*wgCount + wgIndex] = total;
              }

              // swap buffers again, to start the next bit... (b)
              outOffset=inOffset;
              swapOffset=TPW-swapOffset;
              inOffset=lId+swapOffset;
          }

          // finally -
          if(gId < arrayLength(&input)){
              local_prefix_sums[gId]= bit_prefix_sums[bits];
          }
      }

  // this shader re-orders the input (moves it into output_keys&values), given the indexes computed prior

  @compute @workgroup_size(32)
  fn radixReorder(
      @builtin(workgroup_id) wgId: vec3<u32>,
      @builtin(num_workgroups) wgDim: vec3<u32>,
      @builtin(local_invocation_index) lId: u32,
      ){
      let wgIndex = wgId.x;// + (wgId.y*wgDim.z); // todo - this would make much more sense if we just did flat values?
      let wId = wgIndex * WGSize;
      let gId = wId+lId; // our workgroup index * wgSize + local id ==> global id - which is a builtin, if we want it...
      let wgCount = wgDim.x*wgDim.y*wgDim.z;
      if(gId >=arrayLength(&input)){
          return;
      }
      let k = input[gId];
      let v =input_values[gId];
      let local_prefix = local_prefix_sums[gId];

      // where does it go?
      let bits = (k>>currentBit)&0x3;
      let pId = bits*wgCount + wgIndex;
      let pos = block_sums[pId] + local_prefix;

      output_keys[pos]=k;
      output_values[pos]=v;
  }
  `;

function buildRadixPipeline(dev: GPUDevice, module: GPUShaderModule, defs: wgh.ShaderDataDefinitions) {
    const entryPoint = 'radixSort';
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
        label: 'radix blocksum pipeline',
        compute: {
            module,
            entryPoint,
        },
        layout: pipeLayout,
    });
    return pipeline;
}

function buildRadixReorderPipeline(dev: GPUDevice, module: GPUShaderModule, defs: wgh.ShaderDataDefinitions) {
    const entryPoint = 'radixReorder';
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
        label: 'radix reorder pipeline',
        compute: {
            module,
            entryPoint,
        },
        layout: pipeLayout,
    });
    return pipeline;
}
export function buildRadixPipelines(dev: GPUDevice) {
    const module = dev.createShaderModule({ code, label: 'radix sort & reorder' });
    const defs = wgh.makeShaderDataDefinitions(code);
    const radixBlocks = buildRadixPipeline(dev, module, defs);
    const radixReorder = buildRadixReorderPipeline(dev, module, defs);

    return {
        radixBlocks: { pipe: radixBlocks, defs },
        radixReorder: { pipe: radixReorder, defs },
    };
}

type DoubleBuffer<T extends symbol> = {
    A: { radix: ManagedBindGroup<T>; reOrder: ManagedBindGroup<T> };
    B: { radix: ManagedBindGroup<T>; reOrder: ManagedBindGroup<T> };
};

function fullSortBy<T extends symbol>(
    gpu: {
        dev: GPUDevice;
        enc: ManagedCommandEncoder<T>;
        pipelines: ReturnType<typeof buildRadixPipelines> & ReturnType<typeof buildScanPipelines>;
    },
    data: { sortByKeys: GPUBuffer | BufferHandle<T>; values: GPUBuffer | BufferHandle<T>; arrayLengthLimit: number },
    // pass the smallest number of bits that you *KNOW* the values in the keys fit within
    // note that this has nothing to do with how the keys are PACKED, which must always be in 32bit values
    // it simply controls how early to stop the radix-ing process
    bitCount: 4 | 8 | 12 | 16 | 20 | 24 | 28 | 32
) {
    const { sortByKeys: keys, values } = data;
    const { dev, enc, pipelines } = gpu;
    const elems = data.arrayLengthLimit;

    const wgs = Math.ceil(elems / 32);
    const STORAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    const U = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;

    // intermediate results memory //
    // 4 4-byte elements per work-group!!
    const blockSums = enc.getBuffer({ size: wgs * 4 * 4, usage: STORAGE, label: 'radix block sums' });
    const localPrefixSums = enc.getBuffer({
        size: elems * 4,
        usage: STORAGE,
        label: 'local radix prefix sums',
    });
    // we cant quite sort in-place - we use a flipflop double buffer strategy:
    const tmpKeys = enc.getBuffer({ size: elems * 4, usage: STORAGE, label: 'alternate keys' });
    const tmpVals = enc.getBuffer({ size: elems * 4, usage: STORAGE, label: 'alternate values' });

    // die if we're out of memory
    if (!tmpKeys || !tmpVals || !blockSums || !localPrefixSums) {
        return;
    }
    enc.enqueue({ kind: 'copyBufferToBuffer', src: keys, dst: tmpKeys, srcOffset: 0, dstOffset: 0, size: elems * 4 });
    enc.enqueue({ kind: 'copyBufferToBuffer', src: values, dst: tmpVals, srcOffset: 0, dstOffset: 0, size: elems * 4 });

    const bg0L_reorder = pipelines.radixReorder.pipe.getBindGroupLayout(0);
    const bg0L = pipelines.radixBlocks.pipe.getBindGroupLayout(0);
    const bg1L = pipelines.radixReorder.pipe.getBindGroupLayout(1);

    // we use a double-buffer to swap between even/odd pairs of buffer bindings
    // and because there are two passes (radix block sums and reordering) and their bindings are incompatible
    // we make this big looking mess:
    const dblBuffer: DoubleBuffer<T> = {
        A: {
            radix: enc.createBindGroup({
                layout: bg0L,
                label: 'radix sort bindings',
                entries: [
                    { binding: 0, resource: { buffer: keys, size: elems * 4 } },
                    { binding: 1, resource: localPrefixSums },
                    { binding: 2, resource: blockSums },
                    // { binding: 6, resource: sortRange },
                ],
            }),
            reOrder: enc.createBindGroup({
                layout: bg0L_reorder,
                label: 'radix sort bindings',
                entries: [
                    { binding: 0, resource: { buffer: keys, size: elems * 4 } },
                    { binding: 1, resource: localPrefixSums },
                    { binding: 2, resource: blockSums },
                    { binding: 3, resource: tmpKeys },
                    { binding: 4, resource: { buffer: values, size: elems * 4 } },
                    { binding: 5, resource: { buffer: tmpVals, size: elems * 4 } },
                    // { binding: 6, resource: sortRange },
                ],
            }),
        },
        // swap keys/vals with tmpKeys/tmpVals
        B: {
            radix: enc.createBindGroup({
                layout: bg0L,
                label: 'radix sort bindings',
                entries: [
                    { binding: 0, resource: { buffer: tmpKeys, size: elems * 4 } },
                    { binding: 1, resource: localPrefixSums },
                    { binding: 2, resource: blockSums },
                    // { binding: 6, resource: sortRange },
                ],
            }),
            reOrder: enc.createBindGroup({
                layout: bg0L_reorder,
                label: 'radix sort bindings',
                entries: [
                    { binding: 0, resource: { buffer: tmpKeys, size: elems * 4 } },
                    { binding: 1, resource: localPrefixSums },
                    { binding: 2, resource: blockSums },
                    { binding: 3, resource: keys },
                    { binding: 4, resource: { buffer: tmpVals, size: elems * 4 } },
                    { binding: 5, resource: { buffer: values, size: elems * 4 } },
                    // { binding: 6, resource: sortRange },
                ],
            }),
        },
    };
    const swap = () => {
        const tmp = dblBuffer.A;
        dblBuffer.A = dblBuffer.B;
        dblBuffer.B = tmp;
    };

    // all possible pass-counts
    // end with the final data in the original buffers:
    // we handle 2 bits at a time:

    for (var bit = 0; bit < bitCount; bit += 2) {
        // we also need a uniform buffer - for the bitcount
        const uni = enc.getBuffer(
            { size: 4, usage: U, label: `uniform (bitcount)=${bit}` },
            new Uint32Array([bit]).buffer
        )!;
        const bg1 = enc.createBindGroup({
            layout: bg1L,
            label: 'bitcount uniform bindgroup',
            entries: [{ binding: 0, resource: uni }],
        });
        // now - accumulate virtual commands
        // radix block sums!
        enc.enqueue({
            kind: 'computePass',
            commands: [
                { cmd: 'setPipeline', params: [pipelines.radixBlocks.pipe] },
                { cmd: 'setBindGroup', params: [0, dblBuffer.A.radix] },
                { cmd: 'setBindGroup', params: [1, bg1] },
                { cmd: 'dispatchWorkgroups', params: [wgs] },
            ],
        });

        // now - prefix-sum-ify those block-sums!
        exclusiveSum(gpu, { buffer: blockSums, range: { min: 0, max: wgs * 4 } });

        // because we use a double-buffer, the initial values in the tmpBuffers are zero,
        // however, we are only sorting a range - so we do technically need to copy over the others...
        // we could do that... a single time? would that work?
        enc.enqueue({
            kind: 'computePass',
            commands: [
                { cmd: 'setPipeline', params: [pipelines.radixReorder.pipe] },
                { cmd: 'setBindGroup', params: [0, dblBuffer.A.reOrder] },
                { cmd: 'setBindGroup', params: [1, bg1] },
                { cmd: 'dispatchWorkgroups', params: [wgs] },
            ],
        });
        swap();
    }
}

/**
 * sorts both data.sortByKeys and data.values by the values in sortByKeys, ascending, in-place
 *
 * @param enc a managed command encoder, which provides temporary memory allocation, and command encoding (of course)
 * @param range the first and last (exclusive) index of the region of the data to be sorted
 * @param bitCount the number of bits needed to encode the values in sortByKeys - using a lower number than needed will result in incorrect results.
 * @param sortByKeys the "keys" by which to sort
 * @param values an array of values, each associated with a key - sorted according to their associated key
 */
export function sortBy<T extends symbol>(
    gpu: {
        dev: GPUDevice;
        enc: ManagedCommandEncoder<T>;
        pipelines: ReturnType<typeof buildRadixPipelines> & ReturnType<typeof buildScanPipelines>;
    },
    data: {
        sortByKeys: GPUBuffer | BufferHandle<T>;
        values: GPUBuffer | BufferHandle<T>;
        range: { min: number; max: number };
    },
    // pass the smallest number of bits that you *KNOW* the values in the keys fit within
    // note that this has nothing to do with how the keys are PACKED, which must always be in 32bit values
    // it simply controls how early to stop the radix-ing process
    bitCount: 4 | 8 | 12 | 16 | 20 | 24 | 28 | 32
) {
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const { enc } = gpu;
    const { range } = data;
    const span = range.max - range.min;
    const len = data.sortByKeys.size / 4;
    if (range.min === 0 && range.max === len) {
        // sort the whole thing in place
        fullSortBy(gpu, { ...data, arrayLengthLimit: len }, bitCount);
    } else {
        // copy requested range into correctly sized buffer... hmmm
        const tmpKeys = enc.getBuffer({ size: span * 4, usage })!;
        const tmpVals = enc.getBuffer({ size: span * 4, usage })!;
        enc.enqueue({
            kind: 'copyBufferToBuffer',
            src: data.sortByKeys,
            dst: tmpKeys,
            dstOffset: 0,
            size: span * 4,
            srcOffset: range.min * 4,
        });
        enc.enqueue({
            kind: 'copyBufferToBuffer',
            src: data.values,
            dst: tmpVals,
            dstOffset: 0,
            size: span * 4,
            srcOffset: range.min * 4,
        });
        fullSortBy(gpu, { sortByKeys: tmpKeys, values: tmpVals, arrayLengthLimit: span }, bitCount);
        // copy back...
        enc.enqueue({
            kind: 'copyBufferToBuffer',
            dst: data.sortByKeys,
            src: tmpKeys,
            dstOffset: range.min * 4,
            size: span * 4,
            srcOffset: 0,
        });
        enc.enqueue({
            kind: 'copyBufferToBuffer',
            dst: data.values,
            src: tmpVals,
            dstOffset: range.min * 4,
            size: span * 4,
            srcOffset: 0,
        });
    }
}
