import { describe, expect, test, beforeEach } from 'vitest';

type MockGpuBuffer = {
    // for simplicity, we're gonna pretend that gpu buffers hold a single number, that gets mutated by a command
    contents: number;
};
type MockShaderPass = {
    bindings: Record<string, MockGpuBuffer>;
    shader: (b: Record<string, MockGpuBuffer>) => void;
};
type Bindings = Record<string, MockGpuBuffer>;
type Dispatch = { type: 'shaderDispatch'; pass: MockShaderPass };
type WriteBuffer = { type: 'write'; destination: MockGpuBuffer; data: number };
type Command = Dispatch | WriteBuffer;
class MockEncoder {
    private queue: null | Command[];
    constructor() {
        this.queue = [];
    }
    finish() {
        const cmds = this.queue ?? [];
        this.queue = null; // make the encoder poison to try to re-use (just like wgpu)
        return cmds;
    }
    // a simplified interface - just pretend you beginPass, bind,draw,endPass all in one go (because this is a test for illustrating a problem)
    draw(pass: MockShaderPass) {
        if (this.queue !== null) {
            this.queue.push({ type: 'shaderDispatch', pass });
        }
    }
}
class MockDevice {
    queue: Command[];
    constructor() {
        // our (mock) internal queue is what WebGPU folks call "the device timeline"
        // the bug I'm trying to highlight is in part due to the consequences of
        // deferring the effects (eg. writes to memory) until the queue gets flushed
        this.queue = [];
    }
    createCommandEncoder() {
        return new MockEncoder();
    }
    createBuffer(): MockGpuBuffer {
        return { contents: 0 };
    }
    writeBuffer(target: MockGpuBuffer, data: number) {
        this.queue.push({ type: 'write', destination: target, data });
    }
    submit(commands: Command[]) {
        this.queue.push(...commands);
        // run them all right now!
        this.exec();
    }
    private exec() {
        for (const cmd of this.queue) {
            if (cmd.type === 'write') {
                cmd.destination.contents = cmd.data;
            } else {
                cmd.pass.shader(cmd.pass.bindings);
            }
        }
        this.queue = [];
    }
}
describe('the problem with sharing', () => {
    // a pretend gpuDevice, to illustrate the problem!
    let dev = new MockDevice();
    beforeEach(() => {
        dev = new MockDevice();
    });
    // a reasonable "pretend shader"
    const add = (b: Bindings) => {
        b.c.contents = b.a.contents + b.b.contents; // aka. c = a+b
    };
    const mul = (b: Bindings) => {
        b.c.contents = b.a.contents * b.b.contents; // aka. c = a*b
    };

    test('do commands work? - just a sanity check that my mocks work', () => {
        const A = dev.createBuffer();
        const B = dev.createBuffer();
        const C = dev.createBuffer();
        dev.writeBuffer(A, 1);
        dev.writeBuffer(B, 3);
        // just for the sake of realism:
        const enc = dev.createCommandEncoder();
        const bg = { a: A, b: B, c: C }; // bg = bind group
        enc.draw({ shader: add, bindings: bg });
        dev.submit(enc.finish());
        expect(C.contents).toBe(4);
    });
    test('a multi-pass example (sanity check, show common pattern)', () => {
        const A = dev.createBuffer();
        const B = dev.createBuffer();
        const C = dev.createBuffer();
        dev.writeBuffer(A, 1);
        dev.writeBuffer(B, 3);
        const enc = dev.createCommandEncoder();
        const bgAdd = { a: A, b: B, c: C };
        enc.draw({ shader: add, bindings: bgAdd });
        enc.draw({ shader: add, bindings: { a: A, b: C, c: B } }); // B = A + (A + B aka C)
        // note that we used C as an intermediate buffer: the first pass wrote to it, the second pass read that result, and stored the final sum back into B.
        // perhaps in a new function, far far away from the concerns of the previous work to encode the 'add' shader pass:
        const E = dev.createBuffer();
        const D = dev.createBuffer();
        expect(D).toBeDefined();
        dev.writeBuffer(D, 2); // the important observation is that this write happens BEFORE the draw call on the line above!
        const bgMul = { a: B, b: D, c: E };
        enc.draw({ shader: mul, bindings: bgMul });
        dev.submit(enc.finish());
        expect(E.contents).toBe(5 * 2); // D * B
    });
    // an intentionally ridiculous buffer pool - it only has one buffer
    // so it will always recycle a previously used buffer (if its been released)
    // the point here is to illustrate the subtle bugs that buffer pools make it easy to write
    // when combined with queued commands.
    class SillyBufferPool {
        private pooled: MockGpuBuffer;
        private loaned: Set<MockGpuBuffer>;
        constructor(dev: MockDevice) {
            this.pooled = dev.createBuffer();
            this.loaned = new Set();
        }
        acquire() {
            if (this.loaned.has(this.pooled)) {
                return undefined; // we loaned it out already!
            }
            this.loaned.add(this.pooled);
            return this.pooled;
        }
        release(b: MockGpuBuffer) {
            if (this.loaned.has(b)) {
                // return it to the pool
                this.loaned.delete(b);
            }
        }
    }
    test('multipass with our buffer pool', () => {
        // this test is exactly the same as the previous test, except it uses a pool for the intermediate buffers C and D.
        const pool = new SillyBufferPool(dev);
        const A = dev.createBuffer();
        const B = dev.createBuffer();
        const C = pool.acquire()!;
        dev.writeBuffer(A, 1);
        dev.writeBuffer(B, 3);
        const enc = dev.createCommandEncoder();
        const bgAdd = { a: A, b: B, c: C };
        enc.draw({ shader: add, bindings: bgAdd });
        enc.draw({ shader: add, bindings: { a: A, b: C, c: B } }); // B = A + (A + B aka C)
        // note that we used C as an intermediate buffer: the first pass wrote to it, the second pass read that result, and stored the final sum back into B.
        // because we used a pool, it feels like it should be safe to do this:
        pool.release(C); // because we can see we're done with it

        // perhaps in a new function, far far away from the concerns of the previous work to encode the 'add' shader pass:
        const E = dev.createBuffer();
        const D = pool.acquire()!;
        expect(D).toBeDefined();
        dev.writeBuffer(D, 2); // just like the working version of this test (without the pool), this write happens right after the writeBuffer, way up on line 144
        // that means its also happening to the 'intermediate' buffer called C. in this case thats fine, because it was never read in the add() shader
        // however it also means that when we run the multiplication shader, its contents wont be 2, as you'd expect them to be since we just issued a writebuffer(D,2)
        const bgMul = { a: B, b: D, c: E };
        enc.draw({ shader: mul, bindings: bgMul });
        dev.submit(enc.finish());
        console.log(
            E.contents,
            ': E.contents == 20 (B=5 * D=4 instead of 2) because our pool re-used a buffer, and then we wrote to it (by going back to before it was loaned out the first time)'
        );
        expect(E.contents).toBe(5 * 2);
        // this is the same expectation as the working test - but it fails, because D is 4 on the device timeline when the mul shader is run.
    });
    test('multipass with our buffer pool, plus a submit between the borrowings of the buffer make the test pass again!', () => {
        // this test is exactly the same as the previous test, except it uses a pool for the intermediate buffers C and D.
        const pool = new SillyBufferPool(dev);
        const A = dev.createBuffer();
        const B = dev.createBuffer();
        const C = pool.acquire()!;
        dev.writeBuffer(A, 1);
        dev.writeBuffer(B, 3);
        let enc = dev.createCommandEncoder();
        const bgAdd = { a: A, b: B, c: C };
        enc.draw({ shader: add, bindings: bgAdd });
        enc.draw({ shader: add, bindings: { a: A, b: C, c: B } }); // B = A + (A + B aka C)
        // note that we used C as an intermediate buffer: the first pass wrote to it, the second pass read that result, and stored the final sum back into B.
        // because we used a pool, it feels like it should be safe to do this:
        dev.submit(enc.finish()); // this right here makes the next line safe!
        pool.release(C); // because we can see we're done with it
        enc = dev.createCommandEncoder();
        // perhaps in a new function, far far away from the concerns of the previous work to encode the 'add' shader pass:
        const E = dev.createBuffer();
        const D = pool.acquire()!;
        expect(D).toBeDefined();
        dev.writeBuffer(D, 2); // just like the working version of this test (without the pool), this write happens right after the writeBuffer, way up on line 144
        // that means its also happening to the 'intermediate' buffer called C. in this case thats fine, because it was never read in the add() shader
        // however it also means that when we run the multiplication shader, its contents wont be 2, as you'd expect them to be since we just issued a writebuffer(D,2)
        const bgMul = { a: B, b: D, c: E };
        enc.draw({ shader: mul, bindings: bgMul });
        dev.submit(enc.finish());
        expect(E.contents).toBe(5 * 2);
        // this is the same expectation as the working test - but it fails, because D is 4 on the device timeline when the mul shader is run.
    });
});
class Whatever {
    constructor(readonly affectation: string) {}
    method(msg: string) {
        return msg + this.affectation;
    }
}

describe('can I proxy a thing?', () => {
    const w = new Whatever();
    const p = new Proxy(w, {
        get(target, prop, reciever) {
            const v = target[prop];
            if (prop === 'method') {
                return (m) => m + ' injected!';
            }
            if (v instanceof Function) {
                return function (...args) {
                    return v.apply(this === reciever ? target : this, args);
                };
            }
            return Reflect.get(...arguments);
            // return v;
        },
    });
    test('what?', () => {
        expect(p.method('fish')).toEqual('fish injected!');
    });
    // yes... I could use this to make a non-exhaustive override
    // of gpuCommandEncoder... worth a try?
});
