import {
    sortBy as gpuSortBy,
    firstIndexesOfDistinctValues,
    buildRadixPipelines,
    buildScanPipelines,
    SingleQueueMemoryPool,
    BasicBufferPool,
    buildRunStartPipeline,
    buildSumPipeline,
    sumRange,
} from '@alleninstitute/vis-core';

import { map, sortBy } from 'lodash-es';
import delay from 'lodash-es/delay';
import flatMap from 'lodash-es/flatMap';
import keys from 'lodash-es/keys';
import reduce from 'lodash-es/reduce';
export async function init() {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) {
        throw new Error('no webgpu');
    }
    // const canTimestamp = adapter.features.has('timestamp-query');
    const WG_SIZE = 64;

    const device = await adapter?.requestDevice({
        requiredLimits: {
            maxComputeInvocationsPerWorkgroup: WG_SIZE,
            maxComputeWorkgroupSizeX: WG_SIZE,
        },
        requiredFeatures: [],
    });
    if (!device) {
        throw new Error('no webgpu');
    }

    return (n: number) => setupDemo(device, n);
}

// make (very fake) data that expresses the connectedness of cells to brain regions
function makeFakeData(dev: GPUDevice, nRows: number, cellTypes: number[], brainRegions: number[]) {
    const pickRandom = (arr: number[]) => arr[Math.round(Math.random() * arr.length)] ?? arr[0];
    // the fact that this data is a bit nonsense doesnt really matter...
    const region = new Uint32Array(nRows);
    const type = new Uint32Array(nRows);
    const str = new Float32Array(nRows);
    for (let i = 0; i < nRows; i++) {
        region[i] = pickRandom(brainRegions);
        type[i] = pickRandom(cellTypes);
        str[i] = 1.23 + Math.random();
    }
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    // ok but we want it on the gpu - put it there now
    const gpuRegion = dev.createBuffer({ size: nRows * 4, usage });
    const gpuType = dev.createBuffer({ size: nRows * 4, usage });
    const gpuStrength = dev.createBuffer({ size: nRows * 4, usage });
    dev.queue.writeBuffer(gpuRegion, 0, region);
    dev.queue.writeBuffer(gpuType, 0, type);
    dev.queue.writeBuffer(gpuStrength, 0, str);
    return { cpu: { region, type, str }, gpu: { region: gpuRegion, type: gpuType, str: gpuStrength } };
}
type GroupInfo = { key: number; index: number; count: number; sum: number; avg: number };
export async function setupDemo(dev: GPUDevice, nRows: number): Promise<Array<GroupInfo>> {
    // the goal of this computation is to show that we can compute a 2D histogram
    // on the gpu
    // step one - make up some fake data -
    const cellTypes = [0, 1, 2, 3, 4];
    const brainRegions = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    const { cpu, gpu } = makeFakeData(dev, nRows, cellTypes, brainRegions);
    // step two - sort that data!
    const pipelines = {
        ...buildRadixPipelines(dev),
        ...buildScanPipelines(dev),
        ...buildRunStartPipeline(dev),
        sum: buildSumPipeline(dev, 'f32'),
    };
    const basic = new BasicBufferPool(dev);
    const pool = new SingleQueueMemoryPool(dev, basic);
    let enc = dev.createCommandEncoder();
    let pass = enc.beginComputePass();
    // we know that we can sort by type with only 4 bits, because types go from 0..4 (5 distinct)
    // the sorts are in-place!
    gpuSortBy({ dev, pipelines, pass, pool }, { sortByKeys: gpu.type, values: gpu.str }, 4);

    // step three - do the histogram counts thingy
    const groupStarts = dev.createBuffer({
        size: cellTypes.length * 8,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    const readableGroups = dev.createBuffer({
        size: cellTypes.length * 8,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    // we do have to write bs values... in case a certain type had no entries...
    dev.queue.writeBuffer(groupStarts, 0, new Uint32Array(flatMap(cellTypes, (c) => [-1, -1])));
    firstIndexesOfDistinctValues({ dev, pipelines, pass, pool }, gpu.type, groupStarts);
    // to complete the histogram - we have to get async, because we really want to
    // get the ranges out of the buffer we just created
    pass.end();
    enc.copyBufferToBuffer(groupStarts, readableGroups);
    dev.queue.submit([enc.finish()]);
    // all the memory that we had to allocate transiently is now free-able...
    pool.reclaimAll();
    await dev.queue.onSubmittedWorkDone(); // todo - not necessary?
    await readableGroups.mapAsync(GPUMapMode.READ);
    const starts = new Uint32Array(cellTypes.length * 2);
    starts.set(new Uint32Array(readableGroups.getMappedRange())); // copy out
    groupStarts.unmap();
    const groupCounts = startsToCounts(starts, nRows);
    // step 4 - aggregate the strength's of each histogram group
    const allSums = dev.createBuffer({
        size: groupCounts.length * 4,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    })!;

    enc = dev.createCommandEncoder();
    pass = enc.beginComputePass();

    // const groupSums: Record<number, {i:number,buffer:GPUBuffer}> = {};
    // for each group - we want to sum the strength as well -
    // for (const key in groupCounts) {
    const groupSums = map(groupCounts, (g, i) => {
        const answer = sumRange(
            { dev, pool, pass, pipelines: { computeSum: pipelines.sum } },
            { buffer: gpu.str, range: { min: g.index, max: g.index + g.count } }
        );
        return { ...g, sum: answer };
    });
    pass.end();
    for (let i = 0; i < groupSums.length; i++) {
        enc.copyBufferToBuffer(groupSums[i].sum, 0, allSums, i * 4, 4);
    }
    // submit again, as we must read from the gpu...
    dev.queue.submit([enc.finish()]);
    await dev.queue.onSubmittedWorkDone(); // todo - not necessary?
    // for (let i = 0; i < groupCounts.length; i++) {
    //     const E = dev.createCommandEncoder();
    //     const P = E.beginComputePass();
    //     const g = groupCounts[i];
    //     const answer = sumRange(
    //         { dev, pool, pass: P, pipelines: { computeSum: pipelines.sum } },
    //         { buffer: gpu.str, range: { min: g.index, max: g.index + g.count } }
    //     );
    //     P.end();
    //     E.copyBufferToBuffer(answer, allSums, 4);
    //     dev.queue.submit([E.finish()]);
    //     await dev.queue.onSubmittedWorkDone(); // todo - not necessary?
    //     await allSums.mapAsync(GPUMapMode.READ);
    //     const groupSumValues = new Float32Array(groupCounts.length);
    //     const readable = new Float32Array(allSums.getMappedRange());
    //     groupSumValues.set(readable);
    //     allSums.unmap();
    //     console.log(g, groupSumValues);
    // }
    // return groupCounts;
    await allSums.mapAsync(GPUMapMode.READ);
    const groupSumValues = new Float32Array(groupSums.length * 10);
    const readable = new Float32Array(allSums.getMappedRange());
    groupSumValues.set(readable);
    allSums.unmap();
    pool.reclaimAll();
    return map(groupSums, (g, i) => ({ ...g, sum: groupSumValues[i], avg: groupSumValues[i] / g.count }));
}

function startsToCounts(starts: Uint32Array<ArrayBuffer>, total: number) {
    // group starts are sorted... so the indexes must already be sorted!
    const groups: Array<{ key: number; index: number; count: number }> = [];
    for (let i = 0; i < starts.length; i += 2) {
        const [key, index] = [starts[i], starts[i + 1]];
        if (index >= 0) {
            groups.push({ key, index, count: -1 });
        }
    }
    for (let i = 1; i < groups.length; i++) {
        groups[i - 1].count = groups[i].index - groups[i - 1].index;
    }
    groups[groups.length - 1].count = total - groups[groups.length - 1].index;
    // return reduce(
    //     groups,
    //     (acc, cur) => ({ ...acc, [cur.key]: { start: cur.index, count: cur.count } }),
    //     {} as Record<number, { start: number; count: number }>
    // );
    return groups;
}
