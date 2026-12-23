import map from 'lodash-es/map';
import * as wgh from 'webgpu-utils';
import type { BufferHandle, ManagedCommandEncoder } from '../managed-encoder';

// plain old sum - basically just the upsweep portion of prefix-sum
function makeSumShader(type: 'f32' | 'u32' | 'i32', WGSIZE: number) {
    const code = /*wgsl */ `

    var<workgroup> local_sum: array<${type},${WGSIZE}>;
    fn upsweep(lid:u32){
        var step = 2u;
        while(step <= ${WGSIZE}){
            let n = ${WGSIZE} / step;
            if(lid < n){
                let index = (lid+1)*step - 1;
                let other = index-(step>>1);
                local_sum[index]+=local_sum[other];
            }
            workgroupBarrier();
            step = step<<1;
        }
    }
    fn workgroupIndex(wid: vec3<u32>, num_wg: vec3<u32>) -> u32 {
        return wid.x + wid.y * num_wg.x + wid.z * (num_wg.x * num_wg.y);
    }

    fn globalToLocal(lid:u32,gid:u32){
        local_sum[lid]=select(0, input[gid], gid >= range.x && gid < range.y);
    }
    @group(0) @binding(0)
    var<storage, read> input: array<${type}>;
    @group(0) @binding(1)
    var<storage, read_write> block_sum: array<${type}>;

    @group(0) @binding(2)
    var<uniform> range: vec2u;

    @compute @workgroup_size(${WGSIZE})
    fn computeBlockSum(
        @builtin(local_invocation_id) lIndex: vec3<u32>,
        @builtin(workgroup_id) wid: vec3<u32>,
        @builtin(num_workgroups) num_wg: vec3<u32>
        ){
        let lid = lIndex.x;
        let wgIndex = workgroupIndex(wid,num_wg);
        let blockBase = wgIndex * ${WGSIZE};
        let gid = range.x + (blockBase + lid);
        globalToLocal(lid,gid);
        workgroupBarrier();
        upsweep(lid);
        if(lid==0&& wgIndex < arrayLength(&block_sum)){
            block_sum[wgIndex]=local_sum[${WGSIZE}-1];
        }
    }
    `;
    return code;
}

export function buildSumPipeline(dev: GPUDevice, type: 'u32' | 'f32' | 'i32') {
    const code = makeSumShader(type, 32);
    const module = dev.createShaderModule({ code, label: 'sum scan' });

    const defs = wgh.makeShaderDataDefinitions(code);
    const entryPoint = 'computeBlockSum';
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
        label: 'block sum pipeline',
        compute: {
            module,
            entryPoint,
        },
        layout: pipeLayout,
    });
    return { pipe: pipeline, defs };
}

// ugh this is very annoying!
function sumRangeHelper<T extends symbol>(
    gpu: {
        dev: GPUDevice;
        enc: ManagedCommandEncoder<T>;
        layout: GPUBindGroupLayout;
        pipeline: GPUComputePipeline;
    },
    data: { buffer: GPUBuffer | BufferHandle<T>; range: { min: number; max: number } },
    depth: number
): BufferHandle<T> {
    // assume the pipeline has been set already!
    const { dev, enc, layout, pipeline } = gpu;
    const BLOCK = GPUBufferUsage.STORAGE;
    const ANSWER = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC;
    const UNI = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    // how much room do we need for the block sums?
    const { min, max } = data.range;
    const span = max - min;
    const nBlocks = Math.ceil(span / 32);
    const blockSums =
        nBlocks === 1 ? enc.getBuffer({ size: 4, usage: ANSWER }) : enc.getBuffer({ size: 4 * nBlocks, usage: BLOCK });

    const rangeUni = enc.getBuffer({ size: 8, usage: UNI }, new Uint32Array([min, max]).buffer);
    if (!rangeUni || !blockSums) {
        throw new Error('yup we are out of memory');
    }
    const bg0 = enc.createBindGroup({
        layout,
        label: `sum ${min}->${max}`,
        entries: [
            { binding: 0, resource: data.buffer },
            { binding: 1, resource: blockSums },
            { binding: 2, resource: rangeUni },
        ],
    });
    enc.enqueue({
        kind: 'computePass',
        commands: [
            { cmd: 'setPipeline', params: [pipeline] },
            { cmd: 'setBindGroup', params: [0, bg0] },
            { cmd: 'dispatchWorkgroups', params: [nBlocks] },
        ],
    });
    // pass.setBindGroup(0, bg0);
    // pass.dispatchWorkgroups(nBlocks);
    if (nBlocks == 1) {
        return blockSums;
    }
    // yay recursion!
    return sumRangeHelper(gpu, { buffer: blockSums, range: { min: 0, max: nBlocks } }, depth + 1);
}
/**
@param pass an open compute pass on which work will be recorded. the pass will remain open after this call returns.
@param buffer the data to compute the sum of
@param range -the min and max (exclusive) indexes of the buffer over which to sum
@returns a buffer allocated from the pool, containing a single 32bit float, equal to the sum of buffer[range.min.. range.max]
*/
export function sumRange<T extends symbol>(
    gpu: {
        dev: GPUDevice;
        enc: ManagedCommandEncoder<T>;
        pipelines: { computeSum: ReturnType<typeof buildSumPipeline> };
    },
    data: { buffer: GPUBuffer | BufferHandle<T>; range: { min: number; max: number } }
) {
    const { dev, enc, pipelines } = gpu;
    const layout = pipelines.computeSum.pipe.getBindGroupLayout(0);
    // pass.setPipeline(pipelines.computeSum.pipe);
    // recursive - each pass decreases the input size by a factor of 32
    // so even a massive buffer wont result in much recursion depth.
    return sumRangeHelper({ dev, enc, layout, pipeline: pipelines.computeSum.pipe }, data, 0);
}
