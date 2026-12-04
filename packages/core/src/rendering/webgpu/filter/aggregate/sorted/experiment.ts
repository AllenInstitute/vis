import * as wgh from 'webgpu-utils';
import { singleGroupAggregate as code } from './aggregate-sorted';

function buildWriteOnesPipeline(dev: GPUDevice, module: GPUShaderModule, defs: wgh.ShaderDataDefinitions) {
    const initEntrypoint = 'fillOnes';
    const desc: wgh.PipelineDescriptor = {
        compute: {
            entryPoint: initEntrypoint,
        },
    };
    const layouts = wgh.makeBindGroupLayoutDescriptors(defs, desc);
    const pipeLayout: GPUPipelineLayout = dev.createPipelineLayout({
        bindGroupLayouts: layouts.map((d) => dev.createBindGroupLayout(d)),
    });
    const pipeline = dev.createComputePipeline({
        label: 'fill with ones',
        compute: { module, entryPoint: initEntrypoint },
        layout: pipeLayout,
    });
    return { defs, pipeline };
}

function buildGroupedAggregatePipeline(dev: GPUDevice, module: GPUShaderModule, defs: wgh.ShaderDataDefinitions) {
    const entryPoint = 'sumAndCount';
    const desc: wgh.PipelineDescriptor = {
        compute: {
            entryPoint,
        },
    };
    const layouts = wgh.makeBindGroupLayoutDescriptors(defs, desc);
    const pipeLayout: GPUPipelineLayout = dev.createPipelineLayout({
        bindGroupLayouts: layouts.map((d) => dev.createBindGroupLayout(d)),
    });
    const pipeline = dev.createComputePipeline({
        label: 'sum and count',
        compute: { module, entryPoint },
        layout: pipeLayout,
    });
    return { defs, pipeline };
}

function buildCompactResultsPipeline(dev: GPUDevice, module: GPUShaderModule, defs: wgh.ShaderDataDefinitions) {
    const entryPoint = 'compact';
    const desc: wgh.PipelineDescriptor = {
        compute: {
            entryPoint,
        },
    };
    const layouts = wgh.makeBindGroupLayoutDescriptors(defs, desc);
    const pipeLayout: GPUPipelineLayout = dev.createPipelineLayout({
        bindGroupLayouts: layouts.map((d) => dev.createBindGroupLayout(d)),
    });
    const pipeline = dev.createComputePipeline({
        label: 'compact results',
        compute: { module, entryPoint },
        layout: pipeLayout,
    });
    return { defs, pipeline };
}

export function binaryTreeCounts(len: number, workGroupSize: number) {
    const workGroups: number[] = [];
    while (len > 1) {
        // we need 1 thread per pair of elements, and there are workGroupSize threads per workgroup, thus:
        let threads = Math.floor(len / 2);
        let groups = Math.ceil(threads / workGroupSize);
        workGroups.push(groups);
        // the next round of work will be this big:
        len = threads;
    }
    return workGroups;
}
type Init = { pipeline: 'init'; wg: number };
type Agg = { pipeline: 'aggregate'; group: { start: number; end: number }; wgs: number[] };
export function dispatchCounts(elements: number, groupStarts: number[], workGroupSize: number) {
    const init = Math.ceil(elements / (workGroupSize * 4));
    const allIndexes = [...groupStarts, elements];
    const rounds: Array<Init | Agg> = [{ pipeline: 'init', wg: init }];
    for (let i = 0; i < groupStarts.length; i++) {
        const g = { start: allIndexes[i], end: allIndexes[i + 1] };
        const passes = binaryTreeCounts(g.end - g.start, workGroupSize);
        if (passes.length > 0) {
            rounds.push({ pipeline: 'aggregate', group: g, wgs: passes });
        }
    }
    if (rounds.length < 2) return []; // dont init for no reason?
    return rounds;
}

export function allTheStuff(dev: GPUDevice) {
    const module = dev.createShaderModule({ code, label: 'grouped aggregation' });
    const defs = wgh.makeShaderDataDefinitions(code);

    const pipes = {
        init: buildWriteOnesPipeline(dev, module, defs),
        aggregate: buildGroupedAggregatePipeline(dev, module, defs),
        compact: buildCompactResultsPipeline(dev, module, defs),
    };
}
