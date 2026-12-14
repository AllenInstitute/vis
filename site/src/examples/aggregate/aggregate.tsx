import { useCallback, useEffect } from 'react';
import { init, type GroupInfo } from './demo';

let runner: undefined | ((groupBy: 'type' | 'region') => Promise<Array<GroupInfo>>);

export function Aggregate() {
    useEffect(() => {
        init(1000000).then((r) => (runner = r));
    }, []);

    const clickme = useCallback(() => {
        if (runner) {
            const begin = performance.now();
            runner('type').then((c) => {
                console.log('full (with promise overhead) task time (ms): ', performance.now() - begin);
                console.log(c);
            });
            runner('region').then((c) => {
                console.log(
                    '(groupby brain region) full (with promise overhead) task time (ms): ',
                    performance.now() - begin
                );
                console.log(c);
            });
        }
    }, []);

    return (
        <div>
            <button onClick={clickme}>click me</button>
        </div>
    );
}
