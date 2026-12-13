import { useCallback, useEffect } from 'react';
import { init } from './demo';

let runner: undefined | ((n: number) => Promise<Record<number, number>>);

export function Aggregate() {
    useEffect(() => {
        init().then((r) => (runner = r));
    }, []);

    const clickme = useCallback(() => {
        if (runner) {
            runner(40000).then((c) => {
                console.log(c);
            });
        }
    }, []);

    // const handleSubmit = (e: ChangeEvent<unknown>) => {
    //     // Prevent the browser from reloading the page
    //     e.preventDefault();
    //     if ('postContent' in e.target && typeof e.target.postContent === 'object' && e.target.postContent !== null) {
    //         const { postContent } = e.target;
    //         if ('value' in postContent) {
    //             const { value } = postContent;
    //             if (typeof value === 'string') {
    //                 const newValue = JSON.parse(value);
    //                 setParams(newValue);
    //             }
    //         }
    //     }
    // };

    return (
        <div>
            <button onClick={clickme}>click me</button>
        </div>
    );
}
