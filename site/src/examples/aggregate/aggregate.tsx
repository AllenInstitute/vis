import { useCallback, useEffect, useState } from 'react';
import { init, type GroupInfo } from './demo';
import { runTestSuite } from './testing';

let runner: undefined | ((groupBy: 'type' | 'region') => Promise<Array<GroupInfo>>);

export function Aggregate() {
    useEffect(() => {
        init(1000000).then((r) => (runner = r));
        runTestSuite();
    }, []);
    const [byType, setByType] = useState<GroupInfo[]>([]);
    const [byRegion, setByRegion] = useState<GroupInfo[]>([]);
    // const testme = useCallback(async () => {
    //     runTestSuite();
    // }, []);
    const clickme = useCallback(async () => {
        if (runner) {
            // these run concurrently...
            // the memory they use should be independant...
            // so why do the values mess each other up?

            // what if we use await?
            // setByRegion(await runner('region'));
            // console.log('-----------------------------------')
            // setByType(await runner('type'));
            // the issue was that we sort 2 of 3 columns in the first run
            // then we sort the second catory WITH the already-sorted-by-something-else values, assuming they're aligned
            // which they are not - both passes should sort the WHOLE table - we can now drop the awaits!
            // the await makes things fine... except if you do region first... whats up with that?
            // some unitialized thing? that would make sense...
            // especially if the sums intermediate array was not zero at the outset...
            runner('region').then((c) => {
                setByRegion(c);
            });
            runner('type').then((c) => {
                setByType(c);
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
            {/*<button onClick={testme}>Run tests!</button>*/}
        </div>
    );
}
