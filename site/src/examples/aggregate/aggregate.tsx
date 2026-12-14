import { useCallback, useEffect, useState } from 'react';
import { init, type GroupInfo } from './demo';

let runner: undefined | ((groupBy: 'type' | 'region') => Promise<Array<GroupInfo>>);

export function Aggregate() {
    useEffect(() => {
        init(1000000).then((r) => (runner = r));
    }, []);
    const [byType, setByType] = useState<GroupInfo[]>([]);
    const [byRegion, setByRegion] = useState<GroupInfo[]>([]);
    const clickme = useCallback(() => {
        if (runner) {
            const begin = performance.now();
            runner('type').then((c) => {
                console.log('full (with promise overhead) task time (ms): ', performance.now() - begin);
                // console.log(c);
                setByType(c);
            });
            runner('region').then((c) => {
                console.log(
                    '(groupby brain region) full (with promise overhead) task time (ms): ',
                    performance.now() - begin
                );
                // console.log(c);
                setByRegion(c);
            });
        }
    }, []);

    return (
        <div>
            <button onClick={clickme}>Compute!</button>
            <h3>Average by Cell Type</h3>
            <table>
                <thead>
                    <tr>
                        <td>Type</td>
                        <td>Avg</td>
                        <td>Count</td>
                    </tr>
                </thead>
                <tbody>
                    {byType.map((row) => (
                        <tr>
                            <td>{row.key}</td>
                            <td>{row.avg}</td>
                            <td>{row.count}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
            <h3>Average by Brain Region</h3>
            <table>
                <thead>
                    <tr>
                        <td>Region</td>
                        <td>Avg</td>
                        <td>Count</td>
                    </tr>
                </thead>
                <tbody>
                    {byRegion.map((row) => (
                        <tr>
                            <td>{row.key}</td>
                            <td>{row.avg}</td>
                            <td>{row.count}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}
