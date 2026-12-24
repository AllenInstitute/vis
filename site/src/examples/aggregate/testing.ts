// so, we cant really have unit tests for compute shaders... sadly.
// so, lets write some that run in the browser, and just deal with the fact that its annoying

import {
    sumRange,
    sortBy as gpuSortBy,
    firstIndexesOfDistinctValues,
    CmdEncoder,
    type Pool,
    BasicBufferPool,
    buildRadixPipelines,
    buildReOrderPipeline,
    buildScanPipelines,
    buildSumPipeline,
    buildRunStartPipeline,
    exclusiveSum,
} from '@alleninstitute/vis-core';
import { keys } from 'lodash-es';
import sortBy from 'lodash-es/sortBy';

// the main thing to test is the ranged aspect of all the utils - sorts, counts, sums
// const nRows = 32 * 4 + 16; // make it not quite fit in the workgroup size
const NUM_DISTINCT = 12;
const SORT_BITS = 4; //
function makeTestData(nRows: number, numDistinct: number) {
    const ints = new Uint32Array(nRows);
    const floats = new Float32Array(nRows);
    const objects: Array<{ int: number; float: number }> = [];
    for (let i = 0; i < nRows; i++) {
        ints[i] = Math.random() * numDistinct;
        floats[i] = Math.random();
        objects.push({ int: ints[i], float: floats[i] });
    }
    return {
        ints,
        floats,
        objects,
    };
}

function makeExpectedValues(data: ReturnType<typeof makeTestData>, nRows: number, range: { min: number; max: number }) {
    // do the prefixSum of the range... but copy the data out because it mutates in place...
    const prefixSum = new Uint32Array(nRows);
    let ex = 0;
    for (let i = 0; i < nRows; i++) {
        if (i >= range.min && i < range.max) {
            prefixSum[i] = ex;
            ex += data.ints[i];
        } else {
            prefixSum[i] = data.ints[i];
        }
    }
    const sortMe = data.objects.slice(range.min, range.max);
    const sorted = sortBy(sortMe, 'int');
    // now return the sorted data and the unsorted data - as buffers
    const ints = new Uint32Array(nRows);
    ints.set(data.ints);
    const floats = new Float32Array(nRows);
    floats.set(data.floats);
    // do the overwrite:
    const firstIndexes: Record<number, number> = {};
    let total = 0;
    let v: number | undefined = undefined;
    for (let i = range.min; i < range.max; i++) {
        ints[i] = sorted[i - range.min].int;
        floats[i] = sorted[i - range.min].float;
        if (v !== ints[i]) {
            firstIndexes[ints[i]] = i;
        }
        total += floats[i];
        v = ints[i];
    }
    // find the first indexes of the sorted (and only the sorted) values

    return { prefixSum, ints, floats, firstIndexes, total };
}
function buildPipelines(dev: GPUDevice) {
    const computeSum = buildSumPipeline(dev, 'f32');
    return {
        computeSum,
        ...buildScanPipelines(dev),
        ...buildRadixPipelines(dev),
        ...buildRunStartPipeline(dev),
    } as const;
}

export async function runTestSuite() {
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

    const pipelines = buildPipelines(device);

    await doTest(device, pipelines, 'easy, full N mod 32==0 range', {
        nRows: 32 * 4,
        numDistinctValues: 12,
        range: { min: 0, max: 32 * 4 },
    });
    await doTest(device, pipelines, 'single workgroup, [0->16)', {
        nRows: 32,
        numDistinctValues: 12,
        range: { min: 0, max: 16 },
    });
    await doTest(device, pipelines, 'single workgroup, [16->32)', {
        nRows: 32,
        numDistinctValues: 12,
        range: { min: 16, max: 32 },
    });
    await doTest(device, pipelines, 'full range, non-workgroup-divisible # of rows', {
        nRows: 32 * 4 + 16,
        numDistinctValues: 12,
        range: { min: 0, max: 32 * 4 + 16 },
    });
    await doTest(device, pipelines, 'weird range, non-workgroup-divisible # of rows', {
        nRows: 32 * 4 + 16,
        numDistinctValues: 12,
        range: { min: 11, max: 32 * 4 + 13 },
    });
}

async function doTest(
    dev: GPUDevice,
    pipelines: ReturnType<typeof buildPipelines>,
    title: string,
    conditions: {
        nRows: number;
        range: { min: number; max: number };
        numDistinctValues: number;
    }
) {
    const { nRows, range, numDistinctValues } = conditions;
    const data = makeTestData(nRows, numDistinctValues);
    const expected = makeExpectedValues(data, nRows, range);
    const results = await runGPUWork(dev, pipelines, data, nRows, range);

    console.log(`------------------------------------------`);
    console.warn(`running test: ${title}`);
    console.dir(conditions);
    const yay = checkResults(nRows, expected, results);
    if (yay.status === 'fail') {
        console.error(yay.msg);
    } else {
        console.warn('--->PASS!');
    }
}
function checkResults(
    nRows: number,
    expected: ReturnType<typeof makeExpectedValues>,
    results: Awaited<ReturnType<typeof runGPUWork>>
) {
    for (let i = 0; i < nRows; i++) {
        if (expected.prefixSum[i] !== results.pfx[i]) {
            return { msg: 'failure - non-identical ranged prefix sum', status: 'fail' } as const;
        }
    }
    // ints and floats must be identical
    const deltas = new Float32Array(nRows);
    for (let i = 0; i < nRows; i++) {
        deltas[i] = expected.floats[i] - results.floats[i];
    }
    for (let i = 0; i < nRows; i++) {
        if (expected.ints[i] !== results.ints[i]) {
            return { msg: 'failure - non-identical sorted ints!', status: 'fail' } as const;
        }
    }
    for (let i = 0; i < nRows; i++) {
        if (expected.floats[i] !== results.floats[i]) {
            console.log(deltas);
            return { msg: 'failure - non-identical sorted floats!', status: 'fail' } as const;
        }
    }

    // a 32 bit sum might not equal a 64bit sum (cpu)
    const diff = results.total[0] - expected.total;
    if (Math.abs(diff) > 0.001) {
        return {
            msg: `failure: summed range differs! expected ${expected.total} but got ${results.total[0]}`,
            status: 'fail',
        } as const;
    }
    const expectedMatching = keys(expected.firstIndexes).length;
    let nMatching = 0;
    for (let i = 0; i < NUM_DISTINCT; i++) {
        const key = results.indexes[i * 2];
        const index = results.indexes[i * 2 + 1];
        if (key > -1) {
            if (expected.firstIndexes[key] !== index) {
                return {
                    msg: `failure: non-equal index for category: expected ${key}:${expected.firstIndexes[key]} ${key}:${index}`,
                    status: 'fail',
                } as const;
            } else {
                nMatching += 1;
            }
        }
    }
    if (nMatching !== expectedMatching) {
        return {
            msg: `missing first-index keys! expected ${expectedMatching} but got ${nMatching}`,
            status: 'fail',
        } as const;
    }
    return { status: 'succeed' } as const;
}

async function runGPUWork(
    dev: GPUDevice,
    pipelines: ReturnType<typeof buildPipelines>,
    data: { ints: Uint32Array; floats: Float32Array },
    nRows: number,
    range: { min: number; max: number }
) {
    const pool = new BasicBufferPool(dev);
    // ok sort, sum, find-first-indexes-of the range
    // upload test-data to GPU
    const gpuInts = dev.createBuffer({
        size: nRows * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    const gpuPrefix = dev.createBuffer({
        size: nRows * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    const gpuFloats = dev.createBuffer({
        size: nRows * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });

    // readers
    const intsReader = dev.createBuffer({ size: nRows * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const prefixReader = dev.createBuffer({
        size: nRows * 4,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const floatsReader = dev.createBuffer({
        size: nRows * 4,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    const indexResults = dev.createBuffer({
        size: NUM_DISTINCT * 8,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const indexReader = dev.createBuffer({
        size: NUM_DISTINCT * 8,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const gpuSumReader = dev.createBuffer({ size: 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    // initial upload //
    dev.queue.writeBuffer(gpuInts, 0, data.ints);
    dev.queue.writeBuffer(gpuPrefix, 0, data.ints);
    dev.queue.writeBuffer(gpuFloats, 0, data.floats);

    // run the GPU work //
    const enc = new CmdEncoder(dev, pool, Symbol());
    exclusiveSum({ dev, enc, pipelines }, { buffer: gpuPrefix, range });
    enc.enqueue({
        kind: 'copyBufferToBuffer',
        dst: prefixReader,
        src: gpuPrefix,
        dstOffset: 0,
        srcOffset: 0,
        size: nRows * 4,
    });
    gpuSortBy({ dev, enc, pipelines }, { sortByKeys: gpuInts, values: gpuFloats, range }, SORT_BITS);
    // copy out the sorted data now:
    enc.enqueue({
        kind: 'copyBufferToBuffer',
        dst: floatsReader,
        src: gpuFloats,
        dstOffset: 0,
        srcOffset: 0,
        size: nRows * 4,
    });
    enc.enqueue({
        kind: 'copyBufferToBuffer',
        dst: intsReader,
        src: gpuInts,
        dstOffset: 0,
        srcOffset: 0,
        size: nRows * 4,
    });
    // sorts the given range... now sum that range of the sorted floats
    const gpuSum = sumRange({ dev, enc, pipelines }, { buffer: gpuFloats, range });
    // also - count the start-indexes within that range
    firstIndexesOfDistinctValues({ dev, enc, pipelines }, gpuInts, range, indexResults);
    // copy out (where needed...)
    enc.enqueue({
        kind: 'copyBufferToBuffer',
        dst: indexReader,
        src: indexResults,
        dstOffset: 0,
        srcOffset: 0,
        size: NUM_DISTINCT * 8,
    });
    enc.enqueue({ kind: 'copyBufferToBuffer', dst: gpuSumReader, src: gpuSum, dstOffset: 0, srcOffset: 0, size: 4 });
    // the sort happens in place - so read out the original (having been mutated) buffers

    enc.finishAndSubmit();
    // read data back to CPU
    await Promise.all([
        gpuSumReader.mapAsync(GPUMapMode.READ),
        indexReader.mapAsync(GPUMapMode.READ),
        floatsReader.mapAsync(GPUMapMode.READ),
        intsReader.mapAsync(GPUMapMode.READ),
        prefixReader.mapAsync(GPUMapMode.READ),
    ]);
    const total = new Float32Array(1);
    const indexes = new Uint32Array(NUM_DISTINCT * 2);
    const ints = new Uint32Array(nRows);
    const pfx = new Uint32Array(nRows);
    const floats = new Float32Array(nRows);
    // const [t,ind,is,fs]=[gpuSumReader.getMappedRange(),indexReader.getMappedRange()]
    total.set(new Float32Array(gpuSumReader.getMappedRange()));
    indexes.set(new Uint32Array(indexReader.getMappedRange()));
    ints.set(new Uint32Array(intsReader.getMappedRange()));
    pfx.set(new Uint32Array(prefixReader.getMappedRange()));
    floats.set(new Float32Array(floatsReader.getMappedRange()));
    gpuSumReader.unmap();
    indexReader.unmap();
    intsReader.unmap();
    floatsReader.unmap();
    return { total, indexes, floats, ints, pfx };
}
