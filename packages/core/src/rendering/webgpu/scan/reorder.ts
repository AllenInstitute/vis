import { map } from 'lodash-es';
import * as wgh from 'webgpu-utils';
import type { BufferHandle, ManagedCommandEncoder } from '../managed-encoder';

const code = /*wgsl */ `

    @group(0) @binding(0)
    var<storage,read> indexes: array<u32>;
    @group(0) @binding(1)
    var<storage,read> values: array<u32>;
    @group(0) @binding(2)
    var<storage,read_write> reOrdered: array<u32>;
    @group(0) @binding(3)
    var<uniform> range: vec2u;

    @compute @workgroup_size(32)
    fn reorder(
        @builtin(global_invocation_id) gIndex: vec3u,
        ){
        const gId = gIndex.x + range.x;
        if(gId < range.y){
            reOrdered[gId]=values[indexes[gId]];
        }
    }
    `;

// because we often work with many dimensions of data at a time
// and we want to sort it - it would be slow to re-sort the data just to sort (for example)
// cellType by brainRegion AND sort GeneExpression by brainRegion
// instead - we plan to sort the index by brainRegion, and then apply that ordering quickly to any column
// so - sortBy(indexColumn, sortByColumn)
// then
// reOrder(sortedIndex, CellTypeColumn)->SortedCellTypeColumn

export function buildReOrderPipeline(dev: GPUDevice) {
    const module = dev.createShaderModule({ code, label: 'reOrder by Index' });

    const defs = wgh.makeShaderDataDefinitions(code);
    const entryPoint = 'reorder';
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
        label: 'reOrder by Index pipeline',
        compute: {
            module,
            entryPoint,
        },
        layout: pipeLayout,
    });
    return { pipe: pipeline, defs };
}

/**
* moves every value to the location given by index. for example, values[indexes[i]] moves to sortedOutValues[i].
* the intention is to sort a set of indexes, and use those to apply that sorting order to some other buffer without having to re-sort by the same data.
@param pass the open compute pass on which work will be recorded. pass remains open after this call returns.
@param indexes the target indexes of the values in @param values
@param values the values to re-order
@param sortedValuesOut the result buffer.
@param range the min and max (exclusive) index of the OUTPUT buffer to produce results for - note that a value written to an i within the @param range may be sourced from somewhere outside that range.

*/
export function reOrderByIndex<T extends symbol>(
    gpu: {
        dev: GPUDevice;
        enc: ManagedCommandEncoder<T>;
        pipelines: { reOrderByIndex: ReturnType<typeof buildReOrderPipeline> };
    },
    data: {
        indexes: GPUBuffer | BufferHandle<T>;
        values: GPUBuffer | BufferHandle<T>;
        sortedValuesOut: GPUBuffer | BufferHandle<T>;
        range: { min: number; max: number };
    }
) {
    const { dev, enc, pipelines } = gpu;
    const UNI = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    const { indexes, values, sortedValuesOut, range } = data;
    const span = range.max - range.min;
    const nWorkgroups = Math.ceil(span / 32);
    const rangeUni = enc.getBuffer({ size: 8, usage: UNI }, new Uint32Array([range.min, range.max]).buffer);
    if (!rangeUni) {
        throw new Error('out of pool memory!');
    }
    const bgL = pipelines.reOrderByIndex.pipe.getBindGroupLayout(0);
    const bg0 = enc.createBindGroup({
        layout: bgL,
        label: `reOrder`,
        entries: [
            { binding: 0, resource: indexes },
            { binding: 1, resource: values },
            { binding: 2, resource: sortedValuesOut },
            { binding: 3, resource: rangeUni },
        ],
    });
    enc.enqueue({
        kind: 'computePass',
        commands: [
            { cmd: 'setPipeline', params: [pipelines.reOrderByIndex.pipe] },
            { cmd: 'setBindGroup', params: [0, bg0] },
            { cmd: 'dispatchWorkgroups', params: [nWorkgroups] },
        ],
    });
    // pass.setPipeline(pipelines.reOrderByIndex.pipe);
    // pass.setBindGroup(0, bg0);
    // pass.dispatchWorkgroups(nWorkgroups);
}
