/*
thoughts so far:
1. raw buffer pools create memory hazards that are impossible to detect, difficult to coordinate
2. for a transient buffer B, B is always safe to release back to the pool when all commands referencing B (could be multiple open encoders) have been submitted
3. we cant extend GPU platform objects, nor are they valid targets for Mixins (no constructors)
4. Proxies let us make terse overrides, but we'd need proxies for lots of things - GPUDevice, GPUQueue, GPUCommandEncoder, and more. it would be a tangled web
5. unexplored idea: are GPU platform objects simple structures with __brand nominal markings? can we simply edit them in a structural way? is that better than proxies?
6. this file aims to explore the idea of a "managed" command encoder. the encoder comes with a memory pool, and differs from regular encoders, because it does not hand out references to
passes - instead it accepts a sequence of either compute or render pass commands, and then stores those internally for later.
in these virtual pass commands, we may reference gpubuffers as normal... but we'd also like a safe way to refer to transient memory from within the pool - preferably without exposing references to the buffers we provide...

*/

type isUnknown<T> = unknown extends T ? true : false;

type UnkownMap<T extends unknown[]> = T extends [infer I, ...infer rest]
    ? [isUnknown<I>, ...UnkownMap<rest>]
    : T extends []
      ? []
      : never;

export type AllButLast<T extends Array<unknown>> = T extends [...infer first, infer last] ? first : never;

type DropTrailingUnknowns<T extends unknown[]> =
    UnkownMap<T> extends [...infer _first, true]
        ? DropTrailingUnknowns<AllButLast<T>>
        : UnkownMap<T> extends [...infer _first, false]
          ? T
          : T extends []
            ? []
            : never;

// the goal of these types is to capture the argument types of all the overrides of the GPU*.whatever functions we want to express as "Commands"
// aka little objects that will become the call we want to do
// because the webGPU api makes use of overridden function signitures (its nice!), this makes our work a little harder, because:
// according to TS documentation, inferred parameters of an overloaded function will pick the last definition (the longest one) see here: https://www.typescriptlang.org/docs/handbook/utility-types.html#parameterstype
// to combat this, we make this kinda gross pile of types to catch all of them, so our commands can have proper intellisense as we type them
type OneArg<Fn> = Fn extends (...a: [infer A]) => any ? DropTrailingUnknowns<[A]> : never;
type TwoArgs<Fn> = Fn extends (...args: [infer A, infer B]) => any ? DropTrailingUnknowns<[A, B]> : never;
type ThreeArgs<Fn> = Fn extends (...args: [infer A, infer B, infer C]) => any ? DropTrailingUnknowns<[A, B, C]> : never;
type FourArgs<Fn> = Fn extends (...args: [infer A, infer B, infer C, infer D]) => any
    ? DropTrailingUnknowns<[A, B, C, D]>
    : never;
type FiveArgs<Fn> = Fn extends (...args: [infer A, infer B, infer C, infer D, infer E]) => any
    ? DropTrailingUnknowns<[A, B, C, D, E]>
    : never;
type SixArgs<Fn> = Fn extends (...args: [infer A, infer B, infer C, infer D, infer E, infer F]) => any
    ? DropTrailingUnknowns<[A, B, C, D, E, F]>
    : never;

// we stopped at six arg functions - we could do more but this is fine I think -
// note also that functions with more than 6 parameters will still be captured - permutations of optional arguments > 6 but less than the max (for that function) will be missed - its fine.

type OverloadedParameterOptions<Fn extends (...args: any[]) => any> =
    | OneArg<Fn>
    | TwoArgs<Fn>
    | ThreeArgs<Fn>
    | FourArgs<Fn>
    | FiveArgs<Fn>
    | SixArgs<Fn>
    | Parameters<Fn>;

type MethodsOf<T extends {}> = {
    [k in keyof T]: T[k] extends (...args: any[]) => any ? { cmd: k; params: OverloadedParameterOptions<T[k]> } : never;
};

// we want to make a "command" template for every function you could call in render and compute passes
// we want to omit (and then override) any such functions that refer to GPUBuffers - we will override the gpuBuffers to also allow
// our internal BufferHandles, so that our commands can refer to private (transient) memory:
type ComputeOverrides = 'setBindGroup' | 'dispatchWorkgroupsIndirect' | 'end';
type RenderOverrides =
    | 'drawIndirect'
    | 'drawIndexedIndirect'
    | 'setIndexBuffer'
    | 'setBindGroup'
    | 'setVertexBuffer'
    | 'end';

type X = GPURenderPassEncoder['drawIndexedIndirect'];

type ComputePassCommandMap = MethodsOf<Omit<GPUComputePassEncoder, ComputeOverrides>>;
type RenderPassCommandMap = MethodsOf<Omit<GPURenderPassEncoder, RenderOverrides>>;

type OverrideBufferArg<T extends symbol> = BufferHandle<T> | GPUBuffer;
type OverrideBindGroupArg<T extends symbol> = ManagedBindGroup<T> | GPUBindGroup;

// now just grab every value, and union it?
type ComputePassCommand<T extends symbol> =
    | ComputePassCommandMap[keyof ComputePassCommandMap] // the normal ones
    // and now the ones we removed, and should override
    | { cmd: 'setBindGroup'; params: [index: number, bg: OverrideBindGroupArg<T>] }
    | { cmd: 'dispatchWorkgroupsIndirect'; params: [indirectBuffer: OverrideBufferArg<T>, indirectOffset: number] };

type RenderPassCommand<T extends symbol> =
    | RenderPassCommandMap[keyof RenderPassCommandMap] // pass-through compute pass commands
    // and now the ones we removed, and should override
    | { cmd: 'setBindGroup'; params: [index: number, bg: OverrideBindGroupArg<T>] }
    | {
          cmd: 'setIndexBuffer';
          params: [buffer: OverrideBufferArg<T>, indexFormat: GPUIndexFormat, offset?: GPUSize64, size?: GPUSize64];
      }
    | {
          cmd: 'setVertexBuffer';
          params: [slot: GPUIndex32, buffer: OverrideBufferArg<T> | null, offset?: GPUSize64, size?: GPUSize64];
      }
    | { cmd: 'drawIndirect'; params: [indirectBuffer: OverrideBufferArg<T>, indirectOffset: GPUSize64] }
    | { cmd: 'drawIndexedIndirect'; params: [indirectBuffer: OverrideBufferArg<T>, indirectOffset: GPUSize64] };

// the above types need specific command overrides to support placeholders that represent buffers that we would allocate internally on behalf of the caller -
// thats the managed part!

// const x: ComputePassCommand = { cmd: 'setBindGroup', params: [0, null as any as GPUBindGroup] }

// ok, we hav ethe magic thing that enunciates the function and the params of that function, and it handles overrides well enough
// that means we can express an array of commands that we can trivially map to the real methods we'd like to call on an object - but we get to hide the object...

// so what does the thing we want look like?
// and how do we nicely let users declare new buffers (that they dont get references to)
// we could make a declaration fn - but it would be quite annoying if we want the keys (variable names) to not be mispellable
// I think handing out a handle is probably the best option...

export type BufferHandle<T extends symbol> = Readonly<{
    __brand: 'managedBuffer';
    size: number;
    use: number;
    initializationRequired: 'zero' | 'value' | undefined;
    __TAG: T;
}>;
function isBufferHandle<T extends symbol>(b: any, symbol: T): b is BufferHandle<T> {
    return (
        typeof b === 'object' && '__brand' in b && '__TAG' in b && b.__brand === 'managedBuffer' && b.__TAG === symbol
    );
}
function isManagedBindGroup<T extends symbol>(b: any, symbol: T): b is ManagedBindGroup<T> {
    return (
        typeof b === 'object' &&
        '__brand' in b &&
        '__TAG' in b &&
        b.__brand === 'managedBindGroup' &&
        b.__TAG === symbol
    );
}
type MBGResource<T extends symbol> = GPUBindingResource | BufferHandle<T> | { buffer: BufferHandle<T>; size: number };
export type ManagedBindGroup<T extends symbol> = Readonly<{
    __brand: 'managedBindGroup';
    __TAG: T;
    layout: GPUBindGroupLayout;
    entries: ReadonlyArray<Readonly<{ binding: GPUIndex32; resource: MBGResource<T> }>>;
}>;

export interface ManagedCommandEncoder<T extends symbol> {
    getBuffer(desc: GPUBufferDescriptor, initial?: ArrayBuffer): BufferHandle<T> | undefined;
    createBindGroup(desc: {
        layout: GPUBindGroupLayout;
        label?: string;
        entries: ReadonlyArray<{ binding: GPUIndex32; resource: GPUBindingResource | BufferHandle<T> }>;
    }): ManagedBindGroup<T>;

    enqueue(cmd: Command<T>): void;
    finishAndSubmit(): number;
}

interface Pool<R, T> {
    request: (desc: R) => T | undefined;
    release: (t: T) => void;
}

type BufferCopy<T extends symbol> = {
    kind: 'copyBufferToBuffer';
    srcOffset: number;
    src: GPUBuffer | BufferHandle<T>;
    dst: GPUBuffer | BufferHandle<T>;
    dstOffset: number;
    size: number;
};
type ClearBuffer<T extends symbol> = {
    kind: 'clearBuffer';
    dst: GPUBuffer | BufferHandle<T>;
    offset: number;
    size: number;
};
type ComputePass<T extends symbol> = { kind: 'computePass'; commands: ReadonlyArray<ComputePassCommand<T>> };
type RenderPass<T extends symbol> = {
    kind: 'renderPass';
    desc: GPURenderPassDescriptor;
    commands: ReadonlyArray<RenderPassCommand<T>>;
};
type Command<T extends symbol> = BufferCopy<T> | ClearBuffer<T> | ComputePass<T> | RenderPass<T>;

export class CmdEncoder<T extends symbol> implements ManagedCommandEncoder<T> {
    private handles: Map<BufferHandle<T>, GPUBuffer>;
    private bindGroups: Map<ManagedBindGroup<T>, GPUBindGroup>;
    private commands: Command<T>[];

    constructor(
        readonly dev: GPUDevice,
        readonly pool: Pool<GPUBufferDescriptor, GPUBuffer>,
        private readonly TAG: T
    ) {
        this.handles = new Map();
        this.bindGroups = new Map();
        this.commands = [];
    }
    getBuffer(desc: GPUBufferDescriptor, initial?: 0 | ArrayBuffer): BufferHandle<T> | undefined {
        const buffer = this.pool.request({ ...desc, usage: desc.usage | GPUBufferUsage.COPY_DST });

        let init: undefined | 'zero' | 'value' = undefined;
        if (initial !== undefined) {
            init = initial === 0 ? 'zero' : 'value';
        }
        // todo... in the event the desc matches an existing one (and its initial value is not an arraybuffer) in our private set of handles,
        // AND there is no initialization requirement on the request (or the req is "0" meaning we can inject a clearBuffer ON THE QUEUE)
        // we can re-use a matching buffer, right?

        const handle: BufferHandle<T> = {
            __brand: 'managedBuffer',
            __TAG: this.TAG,
            size: desc.size,
            use: desc.usage,
            initializationRequired: init,
        };
        if (buffer) {
            if (initial === 0) {
                // TODO: enqueue a enc.clearBuffer() to set the buffer to zero
            } else if (initial !== undefined) {
                this.dev.queue.writeBuffer(buffer!, 0, initial);
            }
            this.handles.set(handle, buffer);
        }
        return handle;
    }
    private resolveBGE(bge: {
        binding: GPUIndex32;
        resource: GPUBindingResource | BufferHandle<T> | { buffer: BufferHandle<T> };
    }): GPUBindGroupEntry {
        if (isBufferHandle<T>(bge.resource, this.TAG)) {
            return { binding: bge.binding, resource: this.resolveBuffer(bge.resource)! };
        } else if (
            'buffer' in bge.resource &&
            'size' in bge.resource &&
            isBufferHandle<T>(bge.resource.buffer, this.TAG)
        ) {
            // this is a buffer handle, but with its size to be overridden at bind time...
            // return a "GPUBufferBinding"
            const buf = this.resolveBuffer(bge.resource.buffer)!;
            const overrideSize: GPUBufferBinding = { buffer: buf, size: Math.min(bge.resource.size, buf.size) };
            return { binding: bge.binding, resource: overrideSize };
        }
        return bge as GPUBindGroupEntry;
    }
    createBindGroup(desc: {
        layout: GPUBindGroupLayout;
        label?: string;
        entries: readonly {
            binding: GPUIndex32;
            resource: BufferHandle<T> | GPUBindingResource | { buffer: BufferHandle<T>; size: number };
        }[];
    }): ManagedBindGroup<T> {
        const { layout, entries } = desc;
        // real bind groups are cheap... but they are not free
        // so stash them, just as we do with handles
        const handle: ManagedBindGroup<T> = {
            __TAG: this.TAG,
            __brand: 'managedBindGroup',
            entries,
            layout,
        };
        // map the entries to real buffers...
        const real = entries.map((e) => this.resolveBGE(e));
        const bg = this.dev.createBindGroup({ layout, entries: real });
        this.bindGroups.set(handle, bg);
        return handle;
    }
    enqueue(cmd: Command<T>) {
        this.commands.push(cmd);
    }

    private resolveBuffer(handle: GPUBuffer | BufferHandle<T>): GPUBuffer | undefined {
        if (isBufferHandle(handle, this.TAG)) {
            return this.handles.get(handle);
        }
        return handle;
    }
    private resolveBindGroup(bg: ManagedBindGroup<T> | GPUBindGroup) {
        return isManagedBindGroup(bg, this.TAG) ? this.bindGroups.get(bg)! : bg;
    }
    private preClearBuffers(enc: GPUCommandEncoder) {
        // for all the buffers, if they're initialized as 0
        // emit a clearBuffer command for them - because they are from a pool, they
        // may have been already used, and thus potentially not filled with zeroes
        // (webGPU buffers fresh from dev.createBuffer are always initialized to 0)
        for (const [handle, buffer] of this.handles) {
            if (handle.initializationRequired === 'zero') {
                enc.clearBuffer(buffer);
            }
        }
    }
    private execComputePass(pass: GPUComputePassEncoder, cmds: ComputePass<T>['commands']) {
        for (const cmd of cmds) {
            switch (cmd.cmd) {
                case 'setBindGroup':
                    pass.setBindGroup(cmd.params[0], this.resolveBindGroup(cmd.params[1]));
                    break;
                case 'dispatchWorkgroupsIndirect':
                    pass.dispatchWorkgroupsIndirect(this.resolveBuffer(cmd.params[0])!, cmd.params[1]);
                    break;
                default:
                    {
                        const fn = pass[cmd.cmd];
                        fn.apply(pass, cmd.params);
                    }
                    break;
            }
        }
    }
    private execRenderPass(pass: GPURenderPassEncoder, cmds: RenderPass<T>['commands']) {
        for (const cmd of cmds) {
            switch (cmd.cmd) {
                case 'setBindGroup':
                    pass.setBindGroup(cmd.params[0], this.resolveBindGroup(cmd.params[1]));
                    break;
                case 'setIndexBuffer':
                    {
                        const [b, format, ...rest] = cmd.params;
                        pass.setIndexBuffer(this.resolveBuffer(b)!, format, ...rest);
                    }
                    break;
                case 'setVertexBuffer':
                    {
                        const [slot, b, ...rest] = cmd.params;
                        pass.setVertexBuffer(slot, b === null ? b : this.resolveBuffer(b)!, ...rest);
                    }
                    break;
                case 'drawIndirect':
                    pass.drawIndirect(this.resolveBuffer(cmd.params[0])!, cmd.params[1]);
                    break;
                case 'drawIndexedIndirect':
                    pass.drawIndexedIndirect(this.resolveBuffer(cmd.params[0])!, cmd.params[1]);
                    break;
                default:
                    {
                        const fn = pass[cmd.cmd];
                        fn.apply(pass, cmd.params);
                    }
                    break;
            }
        }
    }
    finishAndSubmit(): number {
        const enc = this.dev.createCommandEncoder();
        this.preClearBuffers(enc);
        // commit our commands to an encoder - make them real!
        const workItems = this.commands.length;
        for (const C of this.commands) {
            switch (C.kind) {
                case 'copyBufferToBuffer':
                    // todo null checks
                    enc.copyBufferToBuffer(
                        this.resolveBuffer(C.src)!,
                        C.srcOffset,
                        this.resolveBuffer(C.dst)!,
                        C.dstOffset,
                        C.size
                    );
                    break;
                case 'clearBuffer':
                    enc.clearBuffer(this.resolveBuffer(C.dst)!, C.offset, C.size);
                    break;
                case 'computePass':
                    {
                        const pass = enc.beginComputePass();
                        this.execComputePass(pass, C.commands);
                        pass.end();
                    }
                    break;
                case 'renderPass':
                    {
                        const pass = enc.beginRenderPass(C.desc);
                        this.execRenderPass(pass, C.commands);
                        pass.end();
                    }
                    break;
            }
        }
        this.dev.queue.submit([enc.finish()]);
        // free our transient memory, which we KNOW cannot possibly be referenced outside the commands we just submitted
        // meaning they're free to re-use - there is no way at all for the expected value of any such buffer to change out from under
        // the commands that reference it (because its all committed to the device timeline now)
        for (const tmp of this.handles.values()) {
            this.pool.release(tmp);
        }
        this.handles = new Map();
        this.bindGroups = new Map();
        this.commands = [];
        return workItems;
    }
}

// its not bad...
// how would we write some nice tests?
// hard to do -
