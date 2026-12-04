// the assumption -
// we've got edge indexes in a buffer, they're sorted
// additionally, we have metadata about how many edges are in each group
// lets start with the simplest shader we could write...
// one which aggregates a single group...

// it feels silly - but its almost certainly going to be more optimal to a set of passes
// per group... I hope, because I cant think of a good way to correctly organize the
// tree of threads on the fly - the problem being what if a tree starts just past a power of 2?
// a thread must find its start - thats the start of the group that its in
// then it should bias its index from that starting point?
// this can work - but many threads will just do nothing - we have to not decrease the threadcount
// as we go, because we have no idea up-front what threads live the whole time...
// the question is - is it cheaper to do idle threads, or many more dispatches?
// pick one, try it - hint, try the easy to write one...

export const singleGroupAggregate = /*wgsl */ `


    @group(0) @binding(0) var<storage, read_write> sum: array<f32>;
    @group(0) @binding(1) var<storage, read_write> count: array<u32>;
    @group(0) @binding(2) var<storage, read> groups: array<u32>;
    @group(0) @binding(3) var<storage, write> results: array<vec2f>;

    @group(1) @binding(0) var<uniform> group: u32;
    @group(2) @binding(0) var<uniform> step: u32; // we change this often - it will be helpful to separate!

    fn validIndex(i:u32)->bool{
        let start = groups[group];
        let end = groups[group+1];
        return i >=u.start && i<end;
    }

    @compute @workgroup_size(32)
    fn sumAndCount(
        @builtin(global_invocation_index) gId: u32,
        @builtin(local_invocation_index) local: u32,
    ){
        let start = groups[group];
        let index:u32 = start + (gId * step);
        let offset:u32 = step/2;
        let other = index+offset;
        if (validIndex(index)&&validIndex(other)){
            // do the thing
            sum[index]+=sum[other];
            count[index]+=count[other];
        }
    }

    @compute @workgroup_size(32)
    fn fillOnes(
        @builtin(global_invocation_index) gId: u32,
    ){
    let index = gId*4;
      count[index]=1;
      count[index+1]=1;
      count[index+2]=1;
      count[index+3]=1;
    }

    @compute @workgroup_size(32)
    fn compact(
        @builtin(global_invocation_index) gId: u32,
        ){
        if(gId > arrayLength(groups)-1){
            return; // this would be an invalid read and probably write... so dont?
        }
        let g = groups[gId];
        results[gId] = vec2f(sum[g],f32(count[g]));
    }
  `;
