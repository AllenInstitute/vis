// a blelloch (is this really how its spelled?) exclusive prefix scan

// assuming we do NOT have the subgroups feature

// a bunch of these snippets show up over and over
// so lets keep them as snippets...
function exclusiveSumWgsl(workgroupSize: number) {
    // adapted heavily from the excellent blog: https://yayo1.com/en/blog/webgpu-prefix-sum/
    // most changes are around doing this to a portion of a buffer, rather than the whole thing...
    const exclusiveSum = /*wgsl */ `
        const WG_SIZE = ${workgroupSize};
        fn upsweep(lid:u32) {
            var step = 2u;
            while(step <= WG_SIZE){
                let n = WG_SIZE / step;
                if(lid < n){
                    let index = (lid+1)*step - 1;
                    let other = index-(step>>1);
                    local_sum[index]+=local_sum[other];
                }
                workgroupBarrier();
                step = step<<1;
            }
        }
        fn downsweep(lid:u32) {
            var step = WG_SIZE;
            while(step >=2u){
                let n = WG_SIZE / step;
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
        fn workgroupIndex(wid: vec3<u32>, num_wg: vec3<u32>) -> u32 {
            return wid.x + wid.y * num_wg.x + wid.z * (num_wg.x * num_wg.y);
        }

    @group(0) @binding(0) var<storage, read_write> global_sum: array<u32>;
    @group(0) @binding(1) var<storage, read_write> block_sum: array<u32>;

    @group(1) @binding(0) var<uniform> region: vec2u;

    var<workgroup> local_sum: array<u32, WG_SIZE>;

      @compute @worgroup_size(WG_SIZE)
      fn exclusiveSum(
          @builtin(local_invocation_id) lid: vec3<u32>,
          @builtin(workgroup_id) wid: vec3<u32>,
          @builtin(num_workgroups) num_wg: vec3<u32>
          ) {
            let local_idx = lid.x;
            let wg_linear = workgroupIndex(wid, num_wg);
            let block_base = wg_linear * WG_SIZE;
            let global_idx = region.x+(block_base + local_idx);
            let n = region.y;
            let n_blocks = arrayLength(&block_sum);
            // copy global data to local for our private block sum

            upsweep(local_idx);
            // make this into an exclusive sum - prepare for the downsweep:
            if(local_idx==0){
                if(wg_linear < n_blocks){
                    block_sum[wg_linear]=local_sum[WG_SIZE-1];
                }
                local_sum[WG_SIZE-1]=0;
            }
            workgroupBarrier();
            downsweep(local_idx);
            if(global_idx < n){
                global_sum[global_idx]=local_sum[local_idx];
            }
          }
      }
    @compute @worgroup_size(WG_SIZE)
    fn applyBlockSums(
      @builtin(local_invocation_id) lid: vec3<u32>,
      @builtin(workgroup_id) wid: vec3<u32>,
      @builtin(num_workgroups) num_wg: vec3<u32>){
        let n_data = arrayLength(&global_data);
        let n_blocks = arrayLength(&block_sum);

        let wg_linear = workgroupIndex(wid, num_wg);
        if (wg_linear >= n_blocks) { return; }

        let global_idx = wg_linear * WG_SIZE + lid.x;
        if (global_idx >= n_data) { return; }
        let carry = block_sum[wg_linear];
        global_sum[global_idx] += carry;
      }
    `;
    return exclusiveSum;
}
